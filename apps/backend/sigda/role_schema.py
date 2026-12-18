ROLES = {
    "OPS": {"title": "Saisie et préparation", "description": "Composer les documents, relire les données, finaliser et imprimer directement sans validation hiérarchique."},
    "COORD": {"title": "Coordinatrice", "description": "Lire les dossiers enregistrés par OPS, indiquer leur destination et consigner les suites données."},
    "AP": {"title": "Suivi des dossiers", "description": "Consulter les documents du service, suivre les dossiers en cours et annoter les traitements."},
    "DIRCAB": {"title": "Direction du service", "description": "Superviser le travail des OPS, orienter les dossiers et consulter les résultats du service."},
}

SUPERVISORS = frozenset({"COORD", "AP", "DIRCAB"})
