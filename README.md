# Password Manager

Vault password sync — Expo PWA + FastAPI + MongoDB.

URL: `https://password.colorsdev.tech`

## Architettura (produzione)

DNS su **GoDaddy** → VPS → **nginx edge colorsdev-site** (conf in `/root/nginx-apps/`) + container API sulla rete Docker condivisa.

```
App / PWA → https://password.colorsdev.tech
                │
         GoDaddy DNS (A → VPS)
                │
     nginx colorsdev-site (80/443 + Let's Encrypt)
      ├─ /           → /var/www/root/password-manager/web  (Expo export)
      └─ /api/       → password-manager:8000
                │
         Mongo (DB: password_manager)
```

File chiave:
- conf vhost: `backend/nginx/password.colorsdev.tech.conf` → sul VPS in `/root/nginx-apps/`
- web statico: `/root/password-manager/web` (in container `/var/www/root/password-manager/web`)
- API: container `password-manager` su `backend_app-network`

## Setup una tantum

### 1. DNS (GoDaddy)

Record **A** per `password` (o `password.colorsdev.tech`) → IP del VPS.

### 2. Env backend sul server

```bash
cd /root/password-manager/backend
cp .env.EMPTY .env
# MONGO_URL = stesso cluster di AM (X509)
# DB_NAME=password_manager
# SERVER_SECRET=...lungo e random...
# Certificati in ./certificate/ (client.pem + client-key.pem)
```

### 3. Nginx edge (colorsdev-site) + certificato

1. Copia `password.colorsdev.tech.conf` in `/root/nginx-apps/`
2. `path host /root/password-manager/web` (montato via `/root` → `/var/www/root` sull’edge)
3. Certbot per `password.colorsdev.tech`
4. `docker exec nginx nginx -s reload`  
   (niente mount/recreate su Activity Manager)

### 4. Deploy da PC

```bat
cd backend\bat\deploy
copy config.bat.example config.bat
DEPLOY-ALL.BAT
```

Solo API: `DEPLOY-API.BAT`  
Solo web: `DEPLOY-WEB.BAT`

Dettagli: `backend/bat/deploy/README.md`.

## Frontend (dev)

```bash
cd frontend
# EXPO_PUBLIC_BACKEND_URL=https://password.colorsdev.tech
# oppure http://localhost:8000 in locale
yarn install
npx expo start
```

## Cosa commitare

- Repo **Password Manager** (compose, nginx conf, bat, codice)
- **Non** `.env`, certificati `.pem`, `deploy/config.bat`
- Nuove app / vhost edge: repo **colorsdev-site** (`nginx/apps/`), non Activity Manager

### Sblocco nativo e revoca

Al primo avvio della versione aggiornata l'app nativa rimuove le vecchie
credenziali locali. Accedi con la master e riattiva la biometria solo su un
telefono personale protetto. L'abilitazione richiede la biometria forte del
dispositivo e sostituisce la credenziale nativa precedente per questo account.
L'app affida a SecureStore un valore casuale protetto dalla biometria. Il server
ne conserva l'impronta per un massimo di 30 giorni. Al termine accedi di nuovo
con la password e riabilita lo sblocco.

Esci chiude la sessione corrente. Per revocare anche l'accesso rapido, disabilita
la biometria nell'app oppure apri **Dati** sul web, conferma la master e scegli
**Chiudi le altre sessioni e revoca lo sblocco nativo**. Cambiare la master
revoca lo sblocco nativo e le altre sessioni. Le passkey web eventualmente
registrate in Password Manager si gestiscono separatamente.

Per aggiornare, installa prima l'API e poi i client. I vecchi client nativi
potrebbero ancora usare la modalità precedente fino al loro aggiornamento.
