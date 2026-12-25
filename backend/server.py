from protected_fields import protect, protected_update, reveal, column
from sessions import Sessions
from passkeys import attach_passkeys
from fastapi import Response, FastAPI, APIRouter, HTTPException, status
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
from pathlib import Path
from pydantic import BaseModel, Field, EmailStr
from typing import List, Optional
from datetime import datetime, timedelta
from passlib.context import CryptContext
from cryptography.fernet import Fernet
import base64
import hashlib
import secrets
import hmac
from bson import ObjectId
from bson.errors import InvalidId
import resend

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')

# MongoDB — same Atlas cluster as Activity Manager; dedicated DB_NAME (not MONGO_DB=demo)
mongo_url = os.environ.get('MONGO_URL') or os.environ.get('MONGO_URI')
if not mongo_url:
    raise RuntimeError('Set MONGO_URL or MONGO_URI (reuse Activity Manager Mongo connection string)')

db_name = os.environ.get('DB_NAME') or os.environ.get('MONGO_DB_PASSWORD') or 'password_manager'

# X509 client certs (same files Activity Manager mounts under /app/certificate)
mongo_cert = os.environ.get('MONGO_CERT_PATH', '/app/certificate/client.pem')
mongo_key = os.environ.get('MONGO_KEY_PATH', '/app/certificate/client-key.pem')

mongo_kwargs = {}
if Path(mongo_cert).is_file() and Path(mongo_key).is_file():
    # PyMongo wants cert+key in one PEM for tlsCertificateKeyFile
    combined = Path('/tmp/mongo-client-combined.pem')
    combined.write_text(
        Path(mongo_cert).read_text(encoding='utf-8')
        + '\n'
        + Path(mongo_key).read_text(encoding='utf-8'),
        encoding='utf-8',
    )
    mongo_kwargs['tls'] = True
    mongo_kwargs['tlsCertificateKeyFile'] = str(combined)
elif 'X509' in mongo_url.upper() or 'MONGODB-X509' in mongo_url.upper():
    raise RuntimeError(
        f'X509 URI detected but cert/key not found at {mongo_cert} / {mongo_key}. '
        'Mount Activity Manager certificate folder into the container.'
    )

client = AsyncIOMotorClient(mongo_url, **mongo_kwargs)
db = client[db_name]

# Resend setup (optional — forgot-password needs a key; free tier is enough)
resend.api_key = os.environ.get('RESEND_API_KEY', '')
SENDER_EMAIL = os.environ.get('SENDER_EMAIL', 'onboarding@resend.dev')
SERVER_SECRET = os.environ.get('SERVER_SECRET', '')
if not SERVER_SECRET:
    raise RuntimeError("SERVER_SECRET is required")

# Password hashing context
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

# Encryption setup - generate key from email + server secret
# This allows password entries to remain accessible after master password reset
def get_encryption_key(email: str) -> bytes:
    """Generate a consistent encryption key from email + server secret"""
    combined = f"{email.lower()}:{SERVER_SECRET}"
    key = hashlib.sha256(combined.encode()).digest()
    return base64.urlsafe_b64encode(key)

def encrypt_password(password: str, email: str) -> str:
    """Encrypt a password using email-derived key"""
    key = get_encryption_key(email)
    f = Fernet(key)
    return f.encrypt(password.encode()).decode()

def decrypt_password(encrypted_password: str, email: str) -> str:
    """Decrypt a password using email-derived key"""
    key = get_encryption_key(email)
    f = Fernet(key)
    return f.decrypt(encrypted_password.encode()).decode()

def generate_otp() -> str:
    """Generate a 6-digit OTP code"""
    return f"{secrets.randbelow(1_000_000):06d}"


def otp_digest(owner: str, code: str) -> str:
    payload = f"password-reset-v1:{owner}:{code}".encode()
    return hmac.digest(SERVER_SECRET.encode(), payload, "sha256").hex()


def send_otp_email(to_email: str, otp_code: str) -> bool:
    """Send OTP code via Resend (skipped if RESEND_API_KEY is not configured)"""
    if not resend.api_key:
        logging.error('RESEND_API_KEY not set — cannot send OTP email')
        return False
    try:
        html_content = f"""
        <html>
            <body style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
                <div style="background: #1a1a2e; padding: 30px; border-radius: 12px;">
                    <h1 style="color: #4ecdc4; text-align: center;">🔐 Password Manager</h1>
                    <h2 style="color: #fff; text-align: center;">Codice di Reset Password</h2>
                    <p style="color: #ccc; font-size: 16px; text-align: center;">
                        Hai richiesto il reset della tua password master. Utilizza il codice seguente:
                    </p>
                    <div style="background: #16213e; padding: 20px; border-radius: 8px; text-align: center; margin: 20px 0;">
                        <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #4ecdc4;">{otp_code}</span>
                    </div>
                    <p style="color: #999; font-size: 14px; text-align: center;">
                        Questo codice è valido per 10 minuti.<br/>
                        Se non hai richiesto questo reset, ignora questa email.
                    </p>
                    <p style="color: #4ecdc4; font-size: 12px; text-align: center; margin-top: 30px;">
                        ✓ Le tue password salvate saranno preservate dopo il reset.
                    </p>
                </div>
            </body>
        </html>
        """
        params = {
            "from": SENDER_EMAIL,
            "to": [to_email],
            "subject": "🔐 Codice di Reset - Password Manager",
            "html": html_content,
        }
        response = resend.Emails.send(params)
        logging.info("OTP email sent")
        return True
    except Exception as e:
        logging.error("OTP delivery failed")
        return False

# Create the main app without a prefix
# Behind nginx: https://activity-manager.colorsdev.tech/password-manager/ → this service
app = FastAPI(title="Password Manager API")

# Create a router with the /api prefix
api_router = APIRouter(prefix="/api")
sessions = Sessions(app, api_router, "password")

@api_router.get("/health")
async def health():
    return {"status": "ok", "db": db_name}

# ============ Models ============

class UserCreate(BaseModel):
    email: EmailStr
    master_password: str

class UserLogin(BaseModel):
    email: EmailStr
    master_password: str

class UserResponse(BaseModel):
    user_id: str
    email: str
    created_at: datetime

class ForgotPasswordRequest(BaseModel):
    email: EmailStr

class VerifyOTPResetRequest(BaseModel):
    email: EmailStr
    otp_code: str
    new_master_password: str

class PasswordEntryCreate(BaseModel):
    account_name: str
    username: str
    password: str
    url: Optional[str] = ""
    notes: Optional[str] = ""
    category: str
    tags: List[str] = []
    email: EmailStr

class PasswordEntryUpdate(BaseModel):
    account_name: Optional[str] = None
    username: Optional[str] = None
    password: Optional[str] = None
    url: Optional[str] = None
    notes: Optional[str] = None
    category: Optional[str] = None
    tags: Optional[List[str]] = None
    email: EmailStr

class PasswordEntryResponse(BaseModel):
    id: str
    account_name: str
    username: str
    password: str
    url: str
    notes: str
    category: str
    tags: List[str]
    sort_order: int = 0
    created_at: datetime
    updated_at: datetime

class ReorderPasswordsRequest(BaseModel):
    email: EmailStr
    ordered_ids: List[str]


class SearchRequest(BaseModel):
    query: str
    email: EmailStr


async def migrate_legacy_users():
    """Migrate single master_user + unscoped entries to per-email ownership."""
    legacy = await db.users.find_one({"user_id": "master_user"})
    if legacy and legacy.get("email"):
        email = legacy["email"].lower()
        await db.users.update_one(
            {"_id": legacy["_id"]},
            {"$set": {"user_id": email, "email": email}},
        )
        await db.password_entries.update_many(
            {"owner_email": {"$exists": False}},
            {"$set": {"owner_email": email}},
        )


async def get_user_by_email(email: str):
    await migrate_legacy_users()
    return await db.users.find_one({"email": email.lower()})


async def authenticate_user(email: str, master_password: str):
    user = await get_user_by_email(email)
    if not user or not pwd_context.verify(master_password, user["master_password"]):
        raise HTTPException(status_code=401, detail="Email o password non validi")
    return user


def entry_to_response(entry: dict, owner: str, decrypted_password: str) -> PasswordEntryResponse:
    entry = reveal(entry, get_encryption_key(owner))
    return PasswordEntryResponse(
        id=str(entry["_id"]),
        account_name=entry["account_name"],
        username=entry["username"],
        password=decrypted_password,
        url=entry.get("url") or "",
        notes=entry.get("notes") or "",
        category=entry.get("category") or "Altro",
        tags=entry.get("tags") or [],
        sort_order=int(entry.get("sort_order") or 0),
        created_at=entry["created_at"],
        updated_at=entry["updated_at"],
    )


async def next_sort_order(owner: str) -> int:
    last = await db.password_entries.find_one(
        {"owner_email": owner},
        sort=[("sort_order", -1)],
    )
    if not last:
        return 0
    return int(last.get("sort_order") or 0) + 1


# ============ Auth Routes ============

attach_passkeys(api_router, db, sessions, authenticate_user)


@api_router.post("/auth/setup", response_model=UserResponse)
async def setup_master_password(user: UserCreate, response: Response):
    """Create a new vault account for this email (multi-user)."""
    await migrate_legacy_users()
    email = user.email.lower()
    existing_user = await db.users.find_one({"email": email})
    if existing_user:
        raise HTTPException(status_code=400, detail="Questa email è già registrata. Accedi invece.")

    hashed_password = pwd_context.hash(user.master_password)
    user_doc = {
        "user_id": email,
        "email": email,
        "master_password": hashed_password,
        "created_at": datetime.utcnow(),
    }

    await db.users.insert_one(user_doc)
    sessions.issue(response, email)
    return UserResponse(user_id=email, email=email, created_at=user_doc["created_at"])


@api_router.post("/auth/login")
async def login(credentials: UserLogin, response: Response):
    """Verify email + master password"""
    await authenticate_user(credentials.email, credentials.master_password)
    sessions.issue(response, credentials.email)
    return {"success": True, "message": "Login successful"}


@api_router.get("/auth/check")
async def check_setup(email: Optional[str] = None):
    """Check if any account exists, or if a specific email is registered.

    Without email: never return another user's address (multi-user; no login prefill).
    """
    await migrate_legacy_users()
    if email:
        user = await db.users.find_one({"email": email.lower()})
        return {"is_setup": user is not None, "email": email.lower() if user else ""}
    user = await db.users.find_one()
    return {"is_setup": user is not None, "email": ""}


@api_router.post("/auth/forgot-password")
async def forgot_password(request: ForgotPasswordRequest):
    """Issue a short-lived reset code, scoped to this account."""
    owner = request.email.lower()
    answer = {"success": True, "message": "Se registrato, riceverai un codice via email"}
    user = await get_user_by_email(owner)
    if not user:
        return answer
    now = datetime.utcnow()
    otp = generate_otp()
    proof = otp_digest(owner, otp)
    reserved = await db.users.update_one(
        {"_id": user["_id"], "$or": [
            {"recovery_sent": {"$exists": False}},
            {"recovery_sent": {"$lt": now - timedelta(seconds=90)}},
        ]},
        {"$set": {"recovery_proof": proof, "recovery_sent": now,
                  "recovery_until": now + timedelta(minutes=10), "recovery_tries": 0}},
    )
    if reserved.modified_count == 0:
        return answer
    if not send_otp_email(owner, otp):
        await db.users.update_one(
            {"_id": user["_id"], "recovery_proof": proof},
            {"$unset": {"recovery_proof": "", "recovery_until": "", "recovery_tries": ""}},
        )
        raise HTTPException(503, "Invio temporaneamente non disponibile. Riprova tra due minuti.")
    return answer


@api_router.post("/auth/verify-otp-reset")
async def verify_otp_reset(request: VerifyOTPResetRequest):
    owner = request.email.lower()
    code = request.otp_code
    if len(code) != 6 or not code.isascii() or not code.isdigit() or not request.new_master_password.strip():
        raise HTTPException(400, "Campi non validi")
    record = await db.users.find_one_and_update(
        {"email": owner, "recovery_until": {"$gt": datetime.utcnow()}, "recovery_tries": {"$lt": 5}},
        {"$inc": {"recovery_tries": 1}},
        projection={"recovery_proof": 1, "recovery_sent": 1},
    )
    if not record or not hmac.compare_digest(record["recovery_proof"], otp_digest(owner, code)):
        raise HTTPException(400, "Codice non valido o scaduto")
    hashed_password = pwd_context.hash(request.new_master_password)
    result = await db.users.update_one(
        {"_id": record["_id"], "recovery_proof": record["recovery_proof"],
         "recovery_sent": record["recovery_sent"], "recovery_until": {"$gt": datetime.utcnow()}},
        {"$set": {"master_password": hashed_password},
         "$unset": {"passkeys": "", "device_digest": "", "device_until": "", "recovery_proof": "", "recovery_tries": "", "recovery_until": ""}},
    )
    if result.modified_count != 1:
        raise HTTPException(400, "Codice non valido o scaduto")
    sessions.revoke_user(owner)
    return {"success": True, "message": "Password aggiornata. Registrare di nuovo le eventuali passkey."}


# ============ Password Entry Routes ============

@api_router.post("/passwords", response_model=PasswordEntryResponse)
async def create_password_entry(entry: PasswordEntryCreate):
    """Create a new password entry for the authenticated user"""
    owner = sessions.require(entry.email)
    email = owner

    encrypted_password = encrypt_password(entry.password, email)
    sort_order = await next_sort_order(email)

    entry_doc = {
        "owner_email": email,
        "account_name": entry.account_name,
        "username": entry.username,
        "password": encrypted_password,
        "url": entry.url or "",
        "notes": entry.notes or "",
        "category": entry.category,
        "tags": entry.tags,
        "sort_order": sort_order,
        "created_at": datetime.utcnow(),
        "updated_at": datetime.utcnow(),
    }

    result = await db.password_entries.insert_one(protect(entry_doc, get_encryption_key(owner)))
    entry_doc["_id"] = result.inserted_id
    return entry_to_response(entry_doc, email, entry.password)


@api_router.get("/passwords", response_model=List[PasswordEntryResponse])
async def get_all_passwords(email: EmailStr):
    """Get all password entries for this user (ordered by sort_order)."""
    owner = sessions.require(email)

    entries = await db.password_entries.find({"owner_email": owner}).sort(
        [("sort_order", 1), ("created_at", 1)]
    ).to_list(1000)
    result = []

    for entry in entries:
        try:
            decrypted_password = decrypt_password(entry["password"], owner)
            result.append(entry_to_response(entry, owner, decrypted_password))
        except Exception as e:
            logging.error("get_all_passwords: error")
            continue

    return result


@api_router.put("/passwords/reorder")
async def reorder_passwords(body: ReorderPasswordsRequest):
    """Persist custom order of password entries for this user."""
    owner = sessions.require(body.email)

    if not body.ordered_ids:
        raise HTTPException(status_code=400, detail="ordered_ids vuoto")

    owned = await db.password_entries.find(
        {"owner_email": owner},
        {"_id": 1},
    ).to_list(1000)
    owned_ids = {str(doc["_id"]) for doc in owned}

    for entry_id in body.ordered_ids:
        if entry_id not in owned_ids:
            raise HTTPException(status_code=400, detail=f"Entry non valida: {entry_id}")

    for index, entry_id in enumerate(body.ordered_ids):
        await db.password_entries.update_one(
            {"_id": ObjectId(entry_id), "owner_email": owner},
            {"$set": {"sort_order": index, "updated_at": datetime.utcnow()}},
        )

    return {"success": True, "count": len(body.ordered_ids)}


@api_router.get("/passwords/{entry_id}", response_model=PasswordEntryResponse)
async def get_password_entry(entry_id: str, email: EmailStr):
    """Get a specific password entry"""
    owner = sessions.require(email)

    try:
        entry = await db.password_entries.find_one({"_id": ObjectId(entry_id), "owner_email": owner})
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid entry ID format")

    if not entry:
        raise HTTPException(status_code=404, detail="Password entry not found")

    decrypted_password = decrypt_password(entry["password"], owner)
    return entry_to_response(entry, owner, decrypted_password)


@api_router.put("/passwords/{entry_id}", response_model=PasswordEntryResponse)
async def update_password_entry(entry_id: str, update: PasswordEntryUpdate):
    """Update a password entry"""
    owner = sessions.require(update.email)

    try:
        entry = await db.password_entries.find_one({"_id": ObjectId(entry_id), "owner_email": owner})
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid entry ID format")

    if not entry:
        raise HTTPException(status_code=404, detail="Password entry not found")

    update_doc = {}
    if update.account_name is not None:
        update_doc["account_name"] = update.account_name
    if update.username is not None:
        update_doc["username"] = update.username
    if update.password is not None:
        update_doc["password"] = encrypt_password(update.password, owner)
    if update.url is not None:
        update_doc["url"] = update.url
    if update.notes is not None:
        update_doc["notes"] = update.notes
    if update.category is not None:
        update_doc["category"] = update.category
    if update.tags is not None:
        update_doc["tags"] = update.tags

    update_doc["updated_at"] = datetime.utcnow()

    await db.password_entries.update_one(
        {"_id": ObjectId(entry_id), "owner_email": owner},
        protected_update(update_doc, get_encryption_key(owner)),
    )

    updated_entry = await db.password_entries.find_one({"_id": ObjectId(entry_id)})
    decrypted_password = decrypt_password(updated_entry["password"], owner)
    return entry_to_response(updated_entry, owner, decrypted_password)


@api_router.delete("/passwords/{entry_id}")
async def delete_password_entry(entry_id: str, email: EmailStr):
    """Delete a password entry"""
    owner = sessions.require(email)

    try:
        result = await db.password_entries.delete_one({"_id": ObjectId(entry_id), "owner_email": owner})
    except InvalidId:
        raise HTTPException(status_code=400, detail="Invalid entry ID format")

    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Password entry not found")

    return {"success": True, "message": "Password entry deleted"}


@api_router.post("/passwords/search", response_model=List[PasswordEntryResponse])
async def search_passwords(search: SearchRequest):
    """Search password entries by account name for this user"""
    owner = sessions.require(search.email)

    result = []
    key = get_encryption_key(owner)
    async for entry in db.password_entries.find({"owner_email": owner}):
        readable = reveal(entry, key)
        if search.query.casefold() in readable["account_name"].casefold():
            result.append(entry_to_response(readable, owner, decrypt_password(entry["password"], owner)))
            if len(result) >= 1000:
                break
    return result


@api_router.get("/categories")
async def get_categories():
    """Get all available categories in Italian"""
    categories = [
        "Social Media",
        "Email",
        "Banca",
        "Acquisti",
        "Lavoro",
        "Intrattenimento",
        "Videogiochi",
        "Viaggi",
        "Istruzione",
        "Salute",
        "Altro",
    ]
    return {"categories": categories}

# Include the router in the main app
from privacy_controls import attach_privacy
attach_privacy(api_router, db, sessions, authenticate_user, pwd_context, get_encryption_key, mail=False)
app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=[sessions.origin],
    allow_methods=["*"],
    allow_headers=["Content-Type", "X-Colors-App"],
)

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()
