# Giacenze Magazzino

Piccola app web locale-first per rilevare le quantità fisiche delle materie prime. L'interfaccia e i dati già caricati sono disponibili offline dopo la prima apertura online.

## Avvio

Su Windows fai doppio clic su `Avvia Giacenze.bat` per avviare Uvicorn su `127.0.0.1:8765` e usare l'app dal PC. La finestra resta aperta finché il server è in funzione; chiudi con `Ctrl+C`. Per accedere da tablet fai doppio clic su `Avvia Giacenze Tailscale.bat`: Uvicorn ascolta su `0.0.0.0:8765`, come ProduzioneWeb, e puoi aprire `http://192.168.25.229:8765/` in rete locale oppure `http://100.112.240.67:8765/` tramite Tailscale. Sono richiesti Python e i pacchetti indicati in `requirements.txt`. Service worker, installazione come app e cache offline richiedono `localhost` o un sito HTTPS; l'apertura diretta del file `index.html` e l'accesso HTTP da LAN/Tailscale non abilitano la cache offline del browser.

Per avviare il server solo sul PC fai doppio clic su `Avvia Giacenze.bat`. Per raggiungerlo sulla rete locale fai doppio clic su `Avvia Giacenze Tailscale.bat` e apri dal tablet `http://192.168.25.229:8765/`. Il server si lega a questo indirizzo LAN specifico.

L'accesso diretto Tailscale usa HTTP. I dati viaggiano nel tunnel Tailscale; tuttavia il browser non abilita service worker/PWA per la modalità offline su un indirizzo HTTP. Per l'uso offline persistente e l'installazione PWA su tablet serve un'origine HTTPS; la fotocamera viene aperta tramite il selettore foto/camera del tablet.

## Funzioni

- catalogo Arca in sola lettura con codice, materiale, marca e unità di misura; dalla tabella **Inventario** è possibile assegnare ogni articolo a una categoria, salvando la scelta condivisa sul server;
- conteggio rapido di pallet, sacchi e giacenze dei silos lette dallo screenshot giornaliero; i kg aggregati per materiale sono modificabili e vengono salvati nello storico della rilevazione;
- posizioni silos senza codice o con codice non riconosciuto messe in evidenza e associabili manualmente a un materiale;
- riconoscimento del nome della materia prima da una foto scattata con la fotocamera posteriore;
- conteggio rapido, storico delle rilevazioni ed esportazione CSV;
- esportazione Excel dell'inventario in `\\svrgestionale\condivisa\SGQAS\12_MATERIA PRIMA\_GIACENZA MATERIA PRIMA`, con nome `AAAA.MM.GG-Giacenza Magazzino MP - Deriplast Group S.r.l.xlsx`;
- importazione CSV di riserva, limitata alla famiglia `Mat`;
- inventari salvati sul server e condivisi tra i dispositivi; i dati vengono anche memorizzati localmente per l'uso offline.

La scansione usa Tesseract.js con il modello italiano incluso in `vendor/`. L'immagine viene elaborata sul dispositivo e non viene inviata ad Arca o a un servizio OCR. Al primo caricamento il browser deve scaricare e memorizzare i file OCR; le scansioni successive possono funzionare offline.

Il conteggio dei silos legge lo screenshot BMP più recente dalla cartella `\\10.0.2.59\Dati impianto\Giacenze sili` tramite Tesseract OCR installato sul PC server (rilevato da `PATH` o da `Program Files`). Il server deve poter raggiungere la condivisione e avviare `tesseract.exe`. I dati dello screenshot vengono memorizzati nel browser insieme alla rilevazione per poterli consultare offline; le posizioni che non si possono associare automaticamente restano separate finché non vengono abbinate manualmente.

L'import CSV riconosce le intestazioni `Codice Arca`, `Descrizione` o `Materiale`, `Marca` o `Produttore`, `Famiglia` o `Cd_ARGruppo1`, `UM`, `Pallet`, `Sacchi`, `Data` e `Note`. Descrizione/Materiale e Famiglia sono necessarie; le altre colonne sono facoltative. Sono supportati delimitatori virgola e punto e virgola. Le righe di famiglia diversa da `Mat` o `Materia prima` vengono ignorate.

Il file Excel di esempio presenta il modello come scheda per materia prima con codice Arca, nome commerciale, produttore e conteggi pallet/sacchi. Il file non riporta un campo famiglia, quindi non viene usato per importare l'anagrafica Arca: il filtro `Mat` deve arrivare da Arca o da un'esportazione che includa la famiglia.

## Collegamento Arca

Il server Uvicorn legge i parametri Arca dai file `.env*` nella cartella `env`; non li invia al browser e non li stampa. Interroga Arca in sola lettura tramite `pyodbc` e seleziona `dbo.AR.Cd_ARGruppo1 = 'MAT'` (descrizione gruppo: `MATERIA PRIMA`). Il campo `Cd_ARMarca` viene mostrato come marca Arca, senza presentarlo come produttore.

La giacenza iniziale viene importata dal foglio Excel più recente con l'etichetta `Aggiornato al`; la conta manuale più recente la sostituisce come base quando è successiva. I movimenti firmati dei documenti `CF` e `SC` sul magazzino `CENTR` vengono applicati solo dopo la data/ora di questa base. **Importa giacenza** permette di caricare la nuova conta settimanale `.xlsx`, che diventa la base iniziale e viene archiviata sul server. I codici composti e gli alias noti sono collegati ad Arca; le righe senza codice verificabile sono segnalate. Il browser aggiorna i dati all'avvio, al comando manuale, al ripristino della rete e ogni 30 minuti.

L’import CSV di riserva richiede la colonna Famiglia o `Cd_ARGruppo1` e accetta solo il valore `Mat`/`MAT`. Le righe di altre famiglie vengono ignorate.

## Dati e sincronizzazione

La base della giacenza, il suo storico di import e gli inventari rapidi sono conservati sul PC server in `data`; ogni browser mantiene anche una copia locale per la consultazione offline. Gli inventari si sincronizzano quando si salva, all'apertura della pagina, tornando online e mentre l'app è aperta. Per condividere i dati, tutti i dispositivi devono aprire l'app tramite l'indirizzo LAN o Tailscale del PC server; l'indirizzo `127.0.0.1` è accessibile solo dal PC stesso. Se un inventario era stato salvato localmente sul tablet prima di questa sincronizzazione, apri l'app sul tablet mentre è collegato al server: verrà trasferito e comparirà anche sugli altri dispositivi. Dalla schermata **Inventario** clicca sulla riga di un materiale per modificare subito il suo conteggio; da **Rilevazioni** puoi aprire un inventario e modificarne nota, quantità e peso unitario dei pallet.

La conta manuale più recente diventa la nuova base: le righe e i campi lasciati vuoti vengono considerati zero; i movimenti Arca precedenti alla conta non vengono riapplicati, mentre quelli successivi aggiornano l'inventario. I kg dei pallet sono ricavati dal rapporto tra peso pallet totale e numero di pallet per materiale nel file Excel importato. Per un materiale senza peso nel file, inserisci i kg per pallet durante la conta; il dato viene salvato con la rilevazione e riutilizzato. I sacchi valgono 25 kg ciascuno. La tabella mostra inventario, pallet e sacchi, senza le colonne di base e movimenti CF/SC. L’esportazione CSV consente copia e trasferimento manuale. Le rilevazioni non vengono scritte nel database Arca.
