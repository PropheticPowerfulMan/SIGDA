from unicodedata import combining, normalize

from .catalog import DOCUMENT_TYPES


GUIDES = [
    {
        "title": "Demander et consulter une correction",
        "terms": ["corriger", "rectifier", "correction", "rectificatif", "historique", "revisions", "revision"],
        "text": "Ouvrez le dossier dans le registre. Le Dircab, l’AP et la coordinatrice peuvent demander une "
                "correction motivée à OPS, qui reste seul à modifier ses documents. OPS ouvre le brouillon ou "
                "prépare un rectificatif pour un document déjà émis. Une modification enregistrée rejoint "
                "l’historique des révisions et clôture la demande. Le PDF original reste disponible.",
        "target": "requests",
    },
    {
        "title": "Orienter et annoter un dossier du Dircab",
        "terms": ["registre", "orientation", "destination", "annotation", "annotations", "annoter", "suivi",
                  "traitement", "traite", "orienter", "dircab", "coordinatrice", "coord", "ap", "reouvrir"],
        "text": "Dans le registre du Dircab, ouvrez un dossier enregistré par OPS. Le Dircab, l’AP et la coordinatrice "
                "peuvent indiquer la destination et choisir En cours. Sélectionnez Traité et consignez la suite donnée "
                "dans Annotation. Pour rouvrir le dossier, revenez à En cours et expliquez le motif. "
                "OPS peut lire le suivi de ses documents et les imprimer sans attendre de validation.",
        "target": "requests",
    },
    {
        "title": "Créer un document avec un dossier agent",
        "terms": ["agent", "donnees", "matricule", "base", "creer", "personnaliser", "remplir"],
        "text": "Ouvrez Créer un document. Choisissez le modèle, puis sélectionnez un dossier enregistré dans la base agents. La maintenance prend en charge l’ajout et la correction des agents via l’espace Maintenance et assistance. Complétez les détails du modèle, vérifiez l’aperçu et enregistrez le brouillon. OPS peut finaliser puis imprimer directement le document, sans attendre de validation. La supervision du service voit les dossiers enregistrés. Sur le serveur, le brouillon conserve les données et le texte utilisés.",
        "target": "compose",
    },
    {
        "title": "Imprimer un document A4",
        "terms": ["imprimer", "impression", "papier", "a4", "zoom", "pdf"],
        "text": "Dans Créer un document, choisissez l’agent et le modèle, puis relisez l’aperçu. "
                "Depuis votre espace OPS, cliquez sur Finaliser et préparer l’impression, puis ouvrez le PDF final depuis le registre. Le dialogue du navigateur permet de choisir l’imprimante et le format A4. "
                "Le PDF peut aussi être ouvert dans votre lecteur pour l’impression.",
        "target": "documents",
    },
    {
        "title": "Finaliser et suivre un document",
        "terms": ["demande", "soumettre", "brouillon", "validation", "approbation", "refus"],
        "text": "Depuis OPS, préparez un document ou reprenez un brouillon, puis finalisez-le directement pour impression. Les anciens dossiers à traiter sont repris dans les brouillons OPS. "
                "L’historique conserve les étapes et leurs auteurs.",
        "target": "requests",
    },
    {
        "title": "Comprendre les indicateurs",
        "terms": ["activite", "statistique", "statistiques", "delai", "mediane", "p90", "tracabilite"],
        "text": "Activité présente le journal et les indicateurs. Le taux d’approbation rapporte "
                "les approbations à toutes les décisions. Dans Django, la médiane et le P90 "
                "mesurent les délais entre préparation et finalisation OPS, ou entre soumission et décision pour le circuit existant.",
        "target": "activity",
    },
]

ALIASES = {"attestation-service": ["emploi", "fonction", "affectation"],
           "convocation": ["entretien", "convoquer"],
           "bordereau-transmission": ["transmettre", "envoi", "piece"]}
STOPWORDS = {"de", "du", "des", "la", "le", "les", "un", "une", "pour", "comment", "quel", "quelle", "document", "je"}


def tokens(text):
    plain = "".join(char for char in normalize("NFD", text.casefold()) if not combining(char))
    return {word for word in "".join(char if char.isalnum() else " " for char in plain).split()
            if len(word) > 1 and word not in STOPWORDS}


def local_answer(question):
    words = tokens(question)
    scored = []
    for guide in GUIDES:
        score = len(words & set(guide["terms"]))
        if score:
            scored.append((score, guide["text"], guide["title"], guide["target"], None))
    for key, model in DOCUMENT_TYPES.items():
        score = len(words & (tokens(model.title) | set(ALIASES.get(key, ()))))
        if score:
            scored.append((score, model.description, model.title, "documents", key))
    scored.sort(key=lambda row: row[0], reverse=True)
    selected = scored[:3]
    if not selected:
        return {
            "text": "Je peux vous guider dans le catalogue, l’impression A4, le suivi des dossiers et les statistiques. "
                    "Précisez le document recherché ou l’étape qui vous pose une difficulté.",
            "links": [],
        }
    return {
        "text": "\n\n".join(f"{title}\n{text}" for _, text, title, _, _ in selected),
        "links": [{"label": title, "target": target, "model": model}
                  for _, _, title, target, model in selected],
    }
