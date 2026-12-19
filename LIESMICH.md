# Karten-Editor auf Render

## Einrichten
1. Auf github.com ein neues, privates Repository anlegen.
2. "uploading an existing file" anklicken und den INHALT dieses Ordners hineinziehen
   (server.js, package.json, render.yaml und den Ordner public). Dann "Commit changes".
3. Auf render.com mit GitHub anmelden: New > Blueprint > das Repository auswählen.
4. Bei EDITOR_PASSWORT ein gemeinsames Passwort eintragen (mindestens 8 Zeichen).
5. Anwenden und ein paar Minuten warten. Den Link (…onrender.com) und das Passwort an die Freunde schicken.

## Gut zu wissen
- Kostenlose Datenbanken laufen bei Render nach 30 Tagen ab. Vorher upgraden oder im Editor
  "Sicherung speichern" klicken und die Datei später in einer neuen Datenbank einspielen.
- Die Sicherung enthält alle Beschriftungen, aber nicht das Kartenfoto.
- Neues Passwort: in Render unter Environment EDITOR_PASSWORT ändern. Danach müssen sich alle neu anmelden.
- Update einspielen: server.js und den Ordner public im GitHub-Repository durch die neuen ersetzen
  (Add file > Upload files > Commit changes). Render startet dann neu, eure Daten bleiben erhalten.
