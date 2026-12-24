"""Run with PYTHONPATH=. python tests/passkey_lifecycle.py inside a disposable
test network with a fresh standalone MongoDB on loopback. No app configuration.
"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Response
from motor.motor_asyncio import AsyncIOMotorClient
from webauthn.helpers import bytes_to_base64url

import passkeys as pk


async def run():
    client = AsyncIOMotorClient("mongodb://127.0.0.1:27017", serverSelectionTimeoutMS=5000)
    db = client["passkey_fixture_" + uuid4().hex]
    owner = "fixture@example.invalid"
    await db.users.insert_one({"email": owner})
    sessions = Mock()
    sessions.require.return_value = owner
    sessions.current.get.return_value = "fixture"
    confirm = pk.Confirmation(master_password="fixture")

    async def authenticated(email, _):
        return await db.users.find_one({"email": email})

    router = APIRouter()
    pk.attach_passkeys(router, db, sessions, authenticated)
    routes = {route.path.split("/")[-1]: route.endpoint for route in router.routes}

    async def register(ticket, cid):
        proof = pk.Proof(ticket=ticket, credential={})
        key = SimpleNamespace(credential_id=cid, credential_public_key=b"fixture", sign_count=0)
        with patch.object(pk, "verify_registration_response", return_value=key) as verifier:
            result = await routes["register"](proof)
            assert verifier.call_args.kwargs["require_user_verification"]
            return result

    async def assertion(cid, handle):
        start = await routes["options"]()
        assert start["options"]["userVerification"] == "required"
        return pk.Proof(ticket=start["ticket"], credential={
            "id": cid, "rawId": cid, "type": "public-key", "response": {"userHandle": handle}
        })

    async def generic_failure(proof):
        try:
            await routes["verify"](proof, Response())
        except HTTPException as error:
            assert error.status_code == 400 and error.detail == pk.denied().detail
        else:
            raise AssertionError("Expected generic failure, never a removal signal")

    assert await routes["passkeys"]() == {"enabled": False, "accepted": {}}
    a, b = await asyncio.gather(routes["create"](confirm), routes["create"](confirm))
    handle = a["options"]["user"]["id"]
    assert handle == b["options"]["user"]["id"]
    ids = [bytes_to_base64url(c) for c in (b"one", b"two")]
    await register(a["ticket"], b"one")
    complete = {"enabled": True, "accepted": {handle: ids}}
    assert await register(b["ticket"], b"two") == complete
    assert await routes["passkeys"]() == complete
    assert [x["id"] for x in (await routes["create"](confirm))["options"]["excludeCredentials"]] == ids
    await generic_failure(await assertion(ids[0], handle))  # malformed assertion for known key
    malformed = await assertion("YWJj", handle)
    malformed.credential["rawId"] = ids[0]
    await generic_failure(malformed)
    sessions.issue.assert_not_called()
    verified = SimpleNamespace(credential_id=b"one", new_sign_count=1)
    with patch.object(pk, "verify_authentication_response", return_value=verified) as verifier:
        await generic_failure(await assertion(ids[0], "wrong"))
        result = await routes["verify"](await assertion(ids[0], handle), Response())
        assert result == {"email": owner, **complete}
        assert verifier.call_args.kwargs["require_user_verification"]
    sessions.issue.assert_called_once()
    assert len((await routes["list"]())["items"]) == 2
    await db.users.update_one({"email": owner}, {"$set": {"master_password": "fixture"}})
    partial = await routes["remove"](pk.Removal(master_password="fixture", credential_id=ids[1]), Response())
    assert partial == {"enabled": True, "accepted": {handle:[ids[0]]}}
    assert await routes["passkeys"]() == partial
    # Existing accounts created before stable handles were introduced.
    await db.users.update_one({"email": owner}, {"$unset": {"passkey_handle": ""}})
    assert (await routes["create"](confirm))["options"]["user"]["id"] == handle
    await db.users.update_one({"email": owner}, {"$unset": {"passkey_handle": ""}})
    assert await routes["revoke"](confirm, Response()) == {"enabled": False, "revokedHandles": [handle]}
    assert await routes["passkeys"]() == {"enabled": False, "accepted": {}}
    fresh = await routes["create"](confirm)
    assert fresh["options"]["user"]["id"] == handle
    latest = await register(fresh["ticket"], b"three")
    old = await assertion(ids[0], handle)
    stale = await routes["verify"](old, Response())
    assert stale.status_code == 400 and json.loads(stale.body)["code"] == "unknown_credential"
    await generic_failure(old)  # consumed ticket
    assert latest["accepted"] == {handle: [bytes_to_base64url(b"three")]}
    assert await routes["passkeys"]() == latest
    client.close()
    print("Passkey lifecycle OK")


if __name__ == "__main__":
    asyncio.run(run())
