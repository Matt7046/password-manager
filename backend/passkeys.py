"""Discoverable, user-verified credentials for the hosted vault. No biometric data is sent."""
from collections import OrderedDict
from datetime import datetime, timezone
from secrets import token_bytes, token_urlsafe
from time import monotonic

from fastapi import HTTPException, Response
from fastapi.responses import JSONResponse
from pymongo import ReturnDocument
from pydantic import BaseModel, Field
from webauthn import (
    generate_authentication_options, generate_registration_options, options_to_json,
    verify_authentication_response, verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.structs import (
    AuthenticatorAttachment, AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor,
    ResidentKeyRequirement, UserVerificationRequirement,
)
import json

RP = "password.colorsdev.tech"
ORIGIN = "https://" + RP
UV = UserVerificationRequirement.REQUIRED
MAX_KEYS = 8


class Confirmation(BaseModel):
    master_password: str = Field(min_length=1, max_length=4096)


class Removal(Confirmation):
    credential_id: str = Field(min_length=1, max_length=1400)


class Enroll(Confirmation):
    label: str = Field(default="", max_length=48)


class Proof(BaseModel):
    ticket: str = Field(min_length=32, max_length=80)
    credential: dict


def denied():
    return HTTPException(400, "Passkey non valida o richiesta scaduta. Riprova.")


def accepted_credentials(row):
    """Authenticated clients only. Keep complete lists separate for each user handle."""
    groups = {}
    for key in row.get("passkeys", []):
        groups.setdefault(key["handle"], []).append(key["id"])
    return {"enabled": bool(groups), "accepted": groups}


def attach_passkeys(router, db, sessions, authenticate_user):
    pending = OrderedDict()

    def begin(options, purpose, binding=None):
        now = monotonic()
        while pending and (len(pending) >= 1024 or next(iter(pending.values()))[0] <= now):
            pending.popitem(last=False)
        ticket = token_urlsafe(32)
        pending[ticket] = (now + 120, purpose, options.challenge, binding)
        return {"ticket": ticket, "options": json.loads(options_to_json(options))}

    def consume(proof, purpose):
        item = pending.pop(proof.ticket, None)
        if not item or item[0] <= monotonic() or item[1] != purpose:
            raise denied()
        return item[2:]

    @router.get("/auth/passkeys")
    async def status():
        owner = sessions.require()
        row = await db.users.find_one({"email": owner}, {"passkeys.id": 1, "passkeys.handle": 1})
        return accepted_credentials(row or {})

    @router.post("/auth/passkeys/create")
    async def create(body: Enroll):
        owner = sessions.require()
        user = await authenticate_user(owner, body.master_password)
        keys = user.get("passkeys", [])
        if len(keys) >= MAX_KEYS:
            raise HTTPException(409, "Limite di passkey raggiunto. Revocale prima di riprovare.")
        # A handle identifies the account, even after its last key is revoked.
        # Adopt the original handle on older accounts. Two devices enrolling at
        # the same time must receive the same value.
        saved = user.get("passkey_handle")
        if not saved:
            candidate = keys[0]["handle"] if keys else bytes_to_base64url(token_bytes(32))
            row = await db.users.find_one_and_update(
                {"_id": user["_id"]},
                [{"$set": {"passkey_handle": {"$ifNull": ["$passkey_handle", candidate]}}}],
                projection={"passkey_handle": 1}, return_document=ReturnDocument.AFTER,
            )
            if not row:
                raise denied()
            saved = row["passkey_handle"]
        handle = base64url_to_bytes(saved)
        options = generate_registration_options(
            rp_id=RP, rp_name="Password Manager", user_id=handle, user_name=owner,
            authenticator_selection=AuthenticatorSelectionCriteria(
                authenticator_attachment=AuthenticatorAttachment.PLATFORM,
                resident_key=ResidentKeyRequirement.REQUIRED, user_verification=UV,
            ),
            exclude_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(k["id"])) for k in keys],
        )
        return begin(options, "create", (sessions.current.get(), user["_id"], bytes_to_base64url(handle), getattr(body, "label", "").strip()))

    @router.post("/auth/passkeys/register")
    async def register(body: Proof):
        owner = sessions.require()
        challenge, (session, uid, handle, label) = consume(body, "create")
        if session != sessions.current.get():
            raise denied()
        try:
            verified = verify_registration_response(
                credential=body.credential, expected_challenge=challenge, expected_rp_id=RP,
                expected_origin=ORIGIN, require_user_verification=True,
            )
        except Exception:
            raise denied() from None
        cid = bytes_to_base64url(verified.credential_id)
        if await db.users.find_one({"passkeys.id": cid}, {"_id": 1}):
            raise denied()
        key = {"id": cid, "handle": handle, "key": verified.credential_public_key,
               "counter": verified.sign_count, "label": label, "created_at": datetime.now(timezone.utc)}
        result = await db.users.find_one_and_update(
            {"_id": uid, "email": owner, "passkey_handle": handle, "passkeys.id": {"$ne": cid},
             f"passkeys.{MAX_KEYS - 1}": {"$exists": False}},
            {"$push": {"passkeys": key}},
            projection={"passkeys.id": 1, "passkeys.handle": 1},
            return_document=ReturnDocument.AFTER,
        )
        if not result:
            raise denied()
        return accepted_credentials(result)

    @router.post("/auth/passkeys/options")
    async def options():
        return begin(generate_authentication_options(rp_id=RP, user_verification=UV), "login")

    @router.post("/auth/passkeys/verify")
    async def verify(body: Proof, response: Response):
        challenge, _ = consume(body, "login")
        cid = body.credential.get("id")
        if not isinstance(cid, str) or not 1 <= len(cid) <= 1400:
            raise denied()
        if body.credential.get("type") != "public-key" or body.credential.get("rawId") != cid:
            raise denied()
        user = await db.users.find_one({"passkeys.id": cid}, {"email": 1, "passkeys": 1})
        if not user:
            # Only a missing ID can signal that a credential is obsolete.
            # Expired tickets, bad assertions and transport errors must stay distinct.
            return JSONResponse(status_code=400, content={
                "code": "unknown_credential",
                "detail": "Passkey non più registrata. Scegli un’altra voce o usa la password master.",
            })
        key = next(k for k in user["passkeys"] if k["id"] == cid)
        try:
            verified = verify_authentication_response(
                credential=body.credential, expected_challenge=challenge, expected_origin=ORIGIN,
                expected_rp_id=RP, credential_public_key=key["key"],
                credential_current_sign_count=key["counter"], require_user_verification=True,
            )
            if (bytes_to_base64url(verified.credential_id) != cid
                    or body.credential["response"]["userHandle"] != key["handle"]):
                raise denied()
        except Exception:
            raise denied() from None
        result = await db.users.find_one_and_update(
            {"_id": user["_id"], "passkeys": {"$elemMatch": {"id": cid, "counter": key["counter"]}}},
            {"$set": {"passkeys.$.counter": verified.new_sign_count}},
            projection={"passkeys.id": 1, "passkeys.handle": 1},
            return_document=ReturnDocument.AFTER,
        )
        if not result:
            raise denied()
        sessions.issue(response, user["email"])
        return {"email": user["email"], **accepted_credentials(result)}

    @router.get("/auth/passkeys/list")
    async def devices():
        owner = sessions.require()
        row = await db.users.find_one({"email": owner}, {"passkeys.id": 1, "passkeys.label": 1,
                                                        "passkeys.created_at": 1})
        return {"items": [{"id": k["id"], "label": k.get("label") or f"Passkey {i}",
                           "created_at": k.get("created_at")} for i, k in enumerate((row or {}).get("passkeys", []), 1)]}

    @router.post("/auth/passkeys/remove")
    async def remove(body: Removal, response: Response):
        owner = sessions.require()
        user = await authenticate_user(owner, body.master_password)
        target = next((k for k in user.get("passkeys", []) if k["id"] == body.credential_id), None)
        if not target:
            raise HTTPException(404, "Passkey non presente.")
        row = await db.users.find_one_and_update(
            {"_id": user["_id"], "email": owner, "passkeys.id": target["id"],
             "master_password": user["master_password"]},
            {"$set": {"passkey_handle": user.get("passkey_handle") or target["handle"]},
             "$pull": {"passkeys": {"id": target["id"]}}},
            projection={"passkeys.id": 1, "passkeys.handle": 1},
            return_document=ReturnDocument.AFTER,
        )
        if row is None:
            raise denied()
        sessions.revoke_user(owner)
        sessions.issue(response, owner)
        result = accepted_credentials(row)
        if target["handle"] not in result["accepted"]:
            result["revokedHandles"] = [target["handle"]]
        return result

    @router.post("/auth/passkeys/revoke")
    async def revoke(body: Confirmation, response: Response):
        owner = sessions.require()
        user = await authenticate_user(owner, body.master_password)
        row = await db.users.find_one_and_update(
            {"_id": user["_id"], "email": owner},
            [{"$set": {"passkey_handle": {"$ifNull": [
                "$passkey_handle", {"$arrayElemAt": ["$passkeys.handle", 0]}
            ]}}}, {"$unset": "passkeys"}],
            projection={"passkeys.handle": 1}, return_document=ReturnDocument.BEFORE,
        )
        if not row:
            raise denied()
        sessions.revoke_user(owner)
        sessions.issue(response, owner)
        return {"enabled": False, "revokedHandles": list({k["handle"] for k in row.get("passkeys", [])})}
