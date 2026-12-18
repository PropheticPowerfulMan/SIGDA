# Architecture de SIGDA

SIGDA et SSDC sont des projets indépendants. SIGDA aura ses propres comptes, données, déploiements et procédures d’exploitation.

## Atelier livré

Le parcours guidé alimente les documents depuis `AgentRecord` (SQLite) : nom, matricule, service, fonction et grade. Le serveur relit le dossier du compte OPS et valide les champs propres à chaque modèle. Un ticket signé lié au compte et limité à une heure enregistre la copie des données et le texte dans `DocumentRequest.payload`.

Le déploiement est consacré au service du Directeur de Cabinet. Une base correspond à ce seul périmètre. Avant de reprendre un ancien déploiement couvrant plusieurs services, isoler les données du Dircab et vérifier nominativement les comptes. Il n’y a pas de cloisonnement entre directions d’une même base.

OPS crée, corrige et finalise ses propres documents. Les trois profils de supervision (COORD, AP, DIRCAB) peuvent consulter tous les brouillons enregistrés et les documents finaux du service. Ils renseignent la destination et le traitement. La maintenance a son propre rôle technique. Un compte cumulant des groupes opérationnels ne peut pas agir.

Seul le compte OPS propriétaire enregistre une révision. Une demande motivée de COORD, AP ou DIRCAB est enregistrée dans `CorrectionRequest` et référence le contenu lu. Toute modification effective ajoute une ligne `DocumentRevision` avec la copie complète, l’empreinte SHA-256, le motif et les différences. La résolution référence cette révision. Sur un document émis, on crée un dossier lié par `rectifies`, avec une nouvelle référence. La transaction regroupe enregistrement, archivage, résolution et éventuelle finalisation. Une prévisualisation ne résout aucune demande.

La migration 0008 récupère uniquement la dernière saisie disponible des dossiers existants et rend les anciens dossiers non émis encore en attente à OPS. Les dates ou attributions inconnues ne sont pas inventées. Une empreinte contrôle l’intégrité du contenu. L’exploitation privée doit aussi garantir la conservation et la restauration de la base et de ses sauvegardes. La démo Pages simule les droits et l’historique dans IndexedDB, sans registre central.

Le suivi est distinct de l’émission. Une destination est obligatoire dès la première orientation. Une annotation est exigée pour marquer un dossier traité, le rouvrir ou compléter ses suites. Chaque intervention produit un `RoutingEvent` horodaté avec auteur, rôle, révision du document et version du suivi. Une écriture concurrente obsolète est rejetée. Le suivi ne modifie ni le contenu du document ni son empreinte.

Les anciens dossiers affectés dans le circuit hiérarchique conservent leurs traces. OPS peut les finaliser directement tant qu’ils ne sont ni refusés ni émis. Le PDF final est archivé avec son SHA-256. Les consultations servent ces octets et contrôlent leur empreinte. Avant l’émission, les routes PDF refusent la sortie et les aperçus PNG portent un filigrane.

`RequestEvent` décrit les décisions, `ValidationTask` les responsabilités, `DocumentAccess` les ouvertures de fichiers émis et `UsageEvent` les actions instrumentées (connexions, aperçus, saisie et transitions). Seuls DIRCAB et les mainteneurs habilités accèdent à l’activité globale. Le serveur transmet des métadonnées de calcul, sans corps des documents. `statistics.js`, partagé avec la démonstration publique, calcule les séries calendaires à Kinshasa, les quantiles interpolés, les distributions et l’intervalle de Wilson. Les graphiques sont accompagnés de tableaux accessibles et de leurs définitions. Le journal affiché présente les 50 dernières actions de la période ; les agrégats utilisent toutes les actions disponibles de cette période.

La démonstration GitHub Pages simule les quatre profils opérationnels et la maintenance dans le même navigateur et conserve agents, demandes et événements dans IndexedDB. Les contrôles locaux servent à démontrer les responsabilités, pas à protéger des données. Elle compose la version personnalisée en HTML A4, avec QR local et mise en page Times New Roman si disponible. Le service statique ne reçoit pas les données saisies et ne les synchronise pas entre appareils. Le moteur PDF Django incorpore Times New Roman. Tous les exemples restent fictifs et marqués comme spécimens.

L’Assistant dispose d’un guidage local par correspondance de termes. Le mode GPT optionnel appelle l’API Responses depuis le serveur avec une clé issue de l’environnement, jamais livrée au navigateur. La reformulation transmet le corps du texte à OpenAI uniquement lorsque l’utilisateur choisit cette action. Les sorties sont proposées à la relecture et ne modifient ni le statut d’une demande ni les gabarits.

La PWA de démonstration publique simule la connexion sur GitHub Pages. Elle publie uniquement des données fictives. Pour la démonstration et l’atelier local, le service worker conserve seulement la page de reprise hors connexion.

## Architecture cible

```mermaid
flowchart LR
    UI[Interface React et PWA] --> API[API Django REST]
    UI --> OIDC[Fournisseur d’identité institutionnel]
    API --> OIDC
    API --> DB[(PostgreSQL)]
    API --> Queue[File de génération]
    Queue --> Worker[Service de génération documentaire]
    Worker --> Store[(Stockage documentaire privé)]
    API --> Store
    Public[Consultation publique par identifiant opaque] --> Verify[API de vérification]
    Verify --> Status[(Statuts publics minimaux)]
```

Le service de vérification expose uniquement le statut, la référence, la date et une catégorie générique. Les dossiers agents, les pièces et les rémunérations restent dans le périmètre privé. Le service worker utilise une liste explicite de ressources statiques. Les parcours protégés exigent une connexion au serveur.

## Modèle de données à implémenter

| Entité | Rôle et contraintes |
| --- | --- |
| Agent | Matricule unique, service et fonction. Affectations et grades historisés. |
| Dossier et pièce | Un dossier par agent. Chaque version de pièce possède sa propre empreinte et un objet privé. |
| Modèle et version | Une catégorie documentaire référence une version de modèle validée et ses champs autorisés. |
| Demande et transition | La demande référence l’agent et la version du modèle. Chaque transition journalise l’auteur, la date et le motif. |
| Document et émission | Le brouillon peut être régénéré. L’émission fige le fichier, sa référence et son empreinte. |
| Séquence de référence | Une séquence par direction et année. Attribution dans la même transaction que l’émission avec contrainte d’unicité. |
| Rémunération | Ressource distincte avec habilitation et journalisation des consultations. |
| Vérification | Identifiant opaque et statut de délivrance ou de révocation. |

## Invariants à vérifier avant une recette institutionnelle

- L’identité institutionnelle et l’habilitation métier sont vérifiées côté serveur à chaque action protégée.
- L’accès à une demande ou à une pièce vérifie la ressource demandée, le périmètre du compte et son rôle.
- L’approbation, la signature, la délivrance et la révocation sont des opérations distinctes. Les circuits soumis à la séparation des fonctions refusent l’auto-approbation.
- L’émission lie la référence à la version exacte du modèle et à l’empreinte du fichier final. Une révocation modifie le statut de vérification et conserve la trace de la décision.
- L’atelier de démonstration et le système institutionnel utilisent des déploiements et des jeux de données séparés.

## Maintenance livrée et période de service

`SupportTicket` contient les interventions demandées et leurs réponses. `ServiceValidity` conserve la période annuelle active côté serveur. `MaintenanceEvent` journalise le compte technique, le motif et les changements de validité, d’import ou de suivi. Les quatre profils opérationnels n’ont pas accès à l’administration technique ni à l’ancien endpoint d’écriture des agents, désormais fermé. Un import CSV entièrement validé et transactionnel réalise les ajouts et actualisations pour un compte OPS.

La politique annuelle est explicite : préparation jusqu’au 1er janvier 2027, période initiale jusqu’au 31 décembre 2027 inclus, rappel 30 jours avant l’échéance. La date serveur bloque de nouvelles compositions et soumissions après expiration, sans bloquer la consultation ou l’impression des archives validées. Les validations déjà engagées restent possibles. Aucune commande distante ni porte d’accès cachée n’est introduite ; les mises à jour passent par le dépôt et les habilitations d’exploitation.

Sur Pages, la demande d’intervention reste un fichier local à transmettre, et la validité une simulation JavaScript. La gestion réelle, le journal de maintenance et la file de traitement sont côté Django. L’identité PWA et ses caches demeurent propres à SIGDA. EB Garamond est embarquée pour l’interface scientifique, Times New Roman pour le corps documentaire, avec retrait de première ligne à 50 % de la largeur utile dans les deux moteurs.
