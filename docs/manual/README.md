# Guide utilisateur SIGDA - démonstration

Le guide suit une attestation fictive au sein du service du Dircab. OPS enregistre son brouillon, la coordinatrice l’oriente vers l’AP, OPS le finalise et l’imprime sans attendre de validation. L’AP consigne le résultat. Le Dircab ajoute une consigne de classement. OPS relit cet historique sur téléphone. Chaque intervention de suivi laisse le contenu du document final inchangé.

Un second exemple suit la correction d’une date. La coordinatrice demande la modification à OPS, l’AP compare les révisions archivées et le Dircab demande ensuite une rectification de la pièce finale. OPS conserve l’original et établit un document lié. Le lecteur plein écran et les contrôles de navigation sont présentés au chapitre 3.

La couverture donne un accès direct à chaque profil et le sommaire renvoie aux procédures de maintenance. La supervision documentaire par la coordinatrice, l’AP et le Dircab est indépendante de la gestion des demandes techniques. Sur GitHub Pages, le parcours repose sur le stockage du même navigateur. Les captures du serveur privé utilisent une base Django de démonstration.

- Texte : `manual_content.json`.
- Captures réelles : `screenshots/`, avec leur origine, le format du navigateur, la densité du rendu 4K, les dimensions en pixels et leur SHA-256 dans `captures.json`.
- Illustration du pied de page : `illustrations/pied-page.png`, générée à partir du moteur PDF SIGDA.
- Distribution : `Guide_utilisateur_SIGDA_demo.pdf` ; métadonnées et empreintes dans `guide_manifest.json`.
- Livrable local : `output/pdf/Guide_utilisateur_SIGDA_demo.pdf` à la racine du projet.

## Régénération sur Windows

Disposer de l’environnement Python du projet, Chrome, Playwright et des polices Times New Roman et Segoe UI installées sous licence. Le script de capture peut utiliser `SIGDA_PYTHON`, `SIGDA_PLAYWRIGHT_PATH` et `SIGDA_CHROME` pour adapter les chemins du poste. Il lance uniquement des services locaux fictifs sur les ports 8858 et 8859, avec une base temporaire et un compte technique dont le mot de passe aléatoire n’est ni publié ni affiché.

```powershell
.venv/Scripts/python.exe scripts/build_demo.py
node scripts/capture_manual.cjs
.venv/Scripts/python.exe scripts/build_user_manual.py
.venv/Scripts/python.exe scripts/build_demo.py
```

Pour actualiser uniquement le lecteur et le parcours de correction, utiliser la commande suivante à la place de la capture complète. Elle emploie seulement la simulation publique sur le port 8858 et réutilise les autres illustrations.

~~~powershell
node scripts/capture_manual.cjs --revisions
~~~

La première compilation utilise le guide déjà livré et prépare les écrans à capturer. La dernière actualise le PDF distribué et son empreinte de téléchargement. Les captures utilisent un navigateur isolé, sans profil personnel, et ne contactent aucun serveur institutionnel. Les confirmations sont acquittées automatiquement pendant la capture, à l’exception de l’erreur de connexion explicitement illustrée.

Chaque capture est rendue directement par Chrome avec au moins 3 840 pixels sur son côté le plus long, y compris les panneaux et les vues mobiles. Le PDF embarque les JPEG à leur résolution native. Les écrans et les panneaux ciblés restent entiers, sans rééchantillonnage. L’emblème figure en en-tête et en filigrane sous le contenu de chaque page.

Le document comporte une identité d’édition calculée à partir du texte, du registre des captures, des captures, de l’illustration, de l’emblème et du script de composition. Son empreinte de fichier PDF est enregistrée séparément. Le PDF ne peut pas contenir sa propre empreinte intégrale sans circularité.

Rendre chaque page avec Poppler et vérifier la mise en page avant redistribution. Contrôler aussi le nombre de pages, les liens, les signets et les captures correspondant à chaque profil. Les services et identifiants figurant dans les images sont fictifs ; aucune signature ni aucun cachet réel n’est reproduit.

## Périmètre de publication

Le guide est proposé dans la démonstration GitHub Pages. Les boutons « Lire le manuel » et « Télécharger le PDF » sont disponibles dès la connexion. Tous les profils de démonstration ont aussi accès au lecteur depuis « Manuel d’utilisation » dans le menu. Le mode texte, les numéros de page, le zoom et la recherche facilitent la lecture sur mobile. Son fichier est extérieur aux répertoires statiques Django. La connexion du serveur privé n’affiche pas ce téléchargement. Une adaptation à la production attend une instruction explicite du porteur du projet.

Le site officiel de la Présidence est la source des liens sociaux. Les coordonnées proviennent du document de référence fourni et doivent être confirmées avant un usage réel. La démarche du guide SSDC a inspiré la présentation pas à pas ; SIGDA et SSDC demeurent indépendants.
