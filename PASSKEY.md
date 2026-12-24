# Sblocco con passkey

La versione web di Password Manager su https://password.colorsdev.tech/ supporta le passkey nel browser, nell’app installata e dalla scorciatoia Accedi. Usa HTTPS, un browser aggiornato e un blocco schermo attivo.

1. Accedi con email e password master. Se stai usando la versione precedente, chiudi e riapri la finestra dell’app per aggiornare i file.
2. Tocca l’impronta in alto nella schermata principale. Conferma la password master e scegli **Crea passkey su questo dispositivo**.
3. Completa la verifica di sistema con impronta, riconoscimento del volto o PIN, a seconda del dispositivo. Per il primo test esci e scegli **Sblocca con biometria o PIN**.
4. Se la passkey manca o annulli la richiesta, accedi con la password master. Lo stesso pulsante in alto consente di aggiungere una passkey su un altro dispositivo o revocarle tutte. Puoi poi rimuoverle anche dal gestore passkey del sistema.

L’attivazione precedente alla migrazione richiede una nuova registrazione. Il ripristino della password master revoca le passkey dell’account. Una passkey può essere sincronizzata dal gestore del sistema. La richiesta di verifica dell’utente consente anche il PIN del dispositivo. I dati biometrici restano sul dispositivo.

## Esercizio

Il server usa WebAuthn con origine e identificativo del sito fissati al dominio indicato. Gli account conservano chiavi pubbliche, identificativi casuali e contatori. Le richieste scadono dopo due minuti e sono monouso. Le sessioni e le richieste in corso sono in memoria, quindi questa configurazione usa un solo processo API. Dopo un riavvio è necessario accedere di nuovo. La riapertura completa del client web con passkey registrata richiede di autenticarsi. Se l’app è ancora aperta in secondo piano, usa Esci per bloccare la sessione prima di lasciare il dispositivo.
