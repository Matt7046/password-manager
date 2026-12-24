"""Discoverable, user-verified credentials for the hosted vault. No biometric data is sent."""
from collections import OrderedDict
from secrets import token_bytes, token_urlsafe
from time import monotonic

from fastapi import HTTPException, Response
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


class Proof(BaseModel):
    ticket: str = Field(min_length=32, max_length=80)
    credential: dict


def denied():
    return HTTPException(400, "Passkey non valida o richiesta scaduta. Riprova.")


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
        row = await db.users.find_one({"email": owner}, {"passkeys.id": 1})
        return {"enabled": bool(row and row.get("passkeys"))}

    @router.post("/auth/passkeys/create")
    async def create(body: Confirmation):
        owner = sessions.require()
        user = await authenticate_user(owner, body.master_password)
        keys = user.get("passkeys", [])
        if len(keys) >= MAX_KEYS:
            raise HTTPException(409, "Limite di passkey raggiunto. Revocale prima di riprovare.")
        handle = base64url_to_bytes(keys[0]["handle"]) if keys else token_bytes(32)
        options = generate_registration_options(
            rp_id=RP, rp_name="Password Manager", user_id=handle, user_name=owner,
            authenticator_selection=AuthenticatorSelectionCriteria(
                authenticator_attachment=AuthenticatorAttachment.PLATFORM,
                resident_key=ResidentKeyRequirement.REQUIRED, user_verification=UV,
            ),
            exclude_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(k["id"])) for k in keys],
        )
        return begin(options, "create", (sessions.current.get(), user["_id"], bytes_to_base64url(handle)))

    @router.post("/auth/passkeys/register")
    async def register(body: Proof):
        owner = sessions.require()
        challenge, (session, uid, handle) = consume(body, "create")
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
               "counter": verified.sign_count}
        result = await db.users.update_one(
            {"_id": uid, "email": owner, "passkeys.id": {"$ne": cid},
             f"passkeys.{MAX_KEYS - 1}": {"$exists": False}},
            {"$push": {"passkeys": key}},
        )
        if result.modified_count != 1:
            raise denied()
        return {"enabled": True}

    @router.post("/auth/passkeys/options")
    async def options():
        return begin(generate_authentication_options(rp_id=RP, user_verification=UV), "login")

    @router.post("/auth/passkeys/verify")
    async def verify(body: Proof, response: Response):
        challenge, _ = consume(body, "login")
        cid = body.credential.get("id")
        if not isinstance(cid, str) or not 1 <= len(cid) <= 1400:
            raise denied()
        user = await db.users.find_one({"passkeys.id": cid}, {"email": 1, "passkeys": 1})
        if not user:
            raise denied()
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
        result = await db.users.update_one(
            {"_id": user["_id"], "passkeys": {"$elemMatch": {"id": cid, "counter": key["counter"]}}},
            {"$set": {"passkeys.$.counter": verified.new_sign_count}},
        )
        if result.matched_count != 1:
            raise denied()
        sessions.issue(response, user["email"])
        return {"email": user["email"]}

    @router.post("/auth/passkeys/revoke")
    async def revoke(body: Confirmation, response: Response):
        owner = sessions.require()
        user = await authenticate_user(owner, body.master_password)
        await db.users.update_one({"_id": user["_id"]}, {"$unset": {"passkeys": ""}})
        sessions.revoke_user(owner)
        sessions.issue(response, owner)
        return {"enabled": False}
