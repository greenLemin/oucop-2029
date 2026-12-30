import assert from "node:assert/strict";
import { quizEligibility } from "../lib/chat/quiz-eligibility";

// 1. createdQuiz is true -> always false, even for substantive text.
assert.equal(
  quizEligibility(
    "Vancomycin inhibits bacterial cell wall synthesis by binding to the D-Ala-D-Ala terminus of peptidoglycan precursors [S1]. It is used for serious MRSA infections and requires AUC/MIC monitoring to minimize nephrotoxicity [S1].",
    { createdQuiz: true, citationCount: 1 },
  ),
  false,
  "createdQuiz=true must always return false",
);

// 2. Short / empty answers -> false.
assert.equal(quizEligibility(""), false, "empty string is not eligible");
assert.equal(quizEligibility("   \n\t  "), false, "whitespace-only is not eligible");
assert.equal(
  quizEligibility("Short verified answer."),
  false,
  "short answer under 90 chars is not eligible",
);
assert.equal(
  quizEligibility("Beta-lactams inhibit penicillin-binding proteins in bacteria [S1].", {
    citationCount: 1,
  }),
  false,
  "answer under 90 chars is not eligible even with citation",
);

// 3. Empty flashcard fallback and system insufficient-evidence fallbacks -> false.
assert.equal(
  quizEligibility(
    "No flashcards had linked evidence. Select a different page or try a narrower topic.",
  ),
  false,
  "empty flashcard fallback is not eligible",
);
assert.equal(
  quizEligibility(
    "No flashcards had linked evidence. Select a different page, choose another lecture, or try a narrower topic so I can link each card.",
  ),
  false,
  "longer empty flashcard fallback is not eligible",
);
assert.equal(
  quizEligibility(
    "I couldn’t find enough evidence in the selected sources to answer. Choose a specific lecture, name the topic or attach relevant notes.",
  ),
  false,
  "insufficient-evidence fallback is not eligible",
);
assert.equal(
  quizEligibility(
    "I couldn’t verify enough cited evidence in the selected sources to answer. Choose a specific lecture, name the topic or attach relevant notes.",
  ),
  false,
  "uncited evidence-only fallback is not eligible",
);
assert.equal(
  quizEligibility(
    "I couldn’t find a passage in each selected source. Check the selected documents or try a more specific comparison.",
  ),
  false,
  "missing-comparison fallback is not eligible",
);

// 4. Greetings / pleasantries / generic offers of help -> false.
assert.equal(
  quizEligibility(
    "Hello! How can I help you study today? Feel free to ask any questions about your pharmacy courses, lectures, or practice exams.",
  ),
  false,
  "pure greeting + help offer is not eligible",
);
assert.equal(
  quizEligibility(
    "Hi there! I'm your P2 Finals study assistant. Let me know which topic, lecture, or practice question you'd like to review.",
  ),
  false,
  "assistant introduction greeting is not eligible",
);
assert.equal(
  quizEligibility(
    "You're welcome! Let me know if you have any other questions about this lecture or want to go over another concept before your exam.",
  ),
  false,
  "pleasantry farewell is not eligible",
);

// 5. Greeting followed by substantive study content -> true.
assert.equal(
  quizEligibility(
    "Hello! Beta-lactam antibiotics inhibit bacterial cell wall synthesis by covalently binding penicillin-binding proteins (PBPs). This prevents transpeptidation of peptidoglycan chains, leading to osmotic lysis in actively dividing bacteria.",
  ),
  true,
  "greeting followed by substantive multi-sentence explanation is eligible",
);

// 6. Refusals / inability / out-of-scope responses -> false.
assert.equal(
  quizEligibility(
    "I'm sorry, I cannot answer that question because the supplied course sources do not contain enough information about this topic.",
  ),
  false,
  "explicit refusal citing missing sources is not eligible",
);
assert.equal(
  quizEligibility(
    "Sorry, I am unable to provide medical advice or diagnose a patient. Please consult a licensed pharmacist or clinician for individual patient care.",
  ),
  false,
  "medical advice refusal is not eligible",
);
assert.equal(
  quizEligibility(
    "I don't have access to your personal grades, external websites, or files that have not been uploaded to this study thread.",
  ),
  false,
  "inability / access refusal is not eligible",
);
assert.equal(
  quizEligibility(
    "The provided slides do not cover pediatric dosing for this agent. There is not enough evidence in the selected materials to determine a regimen.",
  ),
  false,
  "source-insufficiency refusal without substantive facts is not eligible",
);

// 7. Clarification prompts -> false.
assert.equal(
  quizEligibility(
    "Could you clarify which lecture or drug class you are asking about? Please share the question text or select a specific source so I can help.",
  ),
  false,
  "clarification prompt is not eligible",
);
assert.equal(
  quizEligibility(
    "Which practice question or slide are you referring to? Do you want a brief overview, a step-by-step calculation, or practice flashcards?",
  ),
  false,
  "interrogative clarification prompt is not eligible",
);

// 8. Substantive factual explanations (multi-sentence declarative) -> true.
assert.equal(
  quizEligibility(
    "ACE inhibitors block angiotensin-converting enzyme, reducing conversion of angiotensin I to angiotensin II. Decreased angiotensin II dilates the efferent glomerular arteriole, which lowers intraglomerular pressure and slows progression of diabetic nephropathy.",
  ),
  true,
  "multi-sentence factual explanation is eligible",
);

// 9. Socratic teach-mode explanation with trailing check question -> true.
assert.equal(
  quizEligibility(
    "Loop diuretics inhibit the Na-K-2Cl cotransporter in the thick ascending limb of the loop of Henle. This abolishes the lumen-positive electrical potential, increasing excretion of sodium, potassium, calcium, and magnesium. Based on that mechanism, why can furosemide cause hypocalcemia while thiazides cause hypercalcemia?",
  ),
  true,
  "Socratic explanation ending with a check question is eligible",
);

// 10. Cited tutor answers (including concise single-sentence cited explanations >= 90 chars) -> true.
assert.equal(
  quizEligibility(
    "Vancomycin inhibits bacterial cell wall synthesis by binding to the D-Ala-D-Ala terminus of peptidoglycan precursors [S1].",
    { citationCount: 1 },
  ),
  true,
  "concise cited tutor answer >= 90 chars is eligible",
);
assert.equal(
  quizEligibility(
    "Long verified answer with enough tokens to exercise post-stream checks and citations [S1]. Additional detail keeps the classifier path active while staying deterministic.",
    { citationCount: 1 },
  ),
  true,
  "multi-sentence cited answer is eligible",
);

// 11. Structured study notes (bullets, headings, tables, flashcards) -> true.
assert.equal(
  quizEligibility(
    "### Aminoglycosides\n- Bind the 30S ribosomal subunit to block initiation and cause mRNA misreading [S1].\n- Exhibit concentration-dependent killing and a prolonged post-antibiotic effect [S1].",
    { citationCount: 1 },
  ),
  true,
  "structured bulleted study notes with heading are eligible",
);
assert.equal(
  quizEligibility(
    "| Drug Class | Target | Key Toxicity |\n| --- | --- | --- |\n| Aminoglycosides | 30S ribosome | Nephrotoxicity, ototoxicity |\n| Fluoroquinolones | DNA gyrase / Topo IV | Tendon rupture, QT prolongation |",
  ),
  true,
  "markdown comparison table is eligible",
);
assert.equal(
  quizEligibility(
    "What is the mechanism of vancomycin? :: Binds D-Ala-D-Ala to inhibit cell wall synthesis [S1]\nWhat is a key adverse effect of vancomycin? :: Nephrotoxicity and infusion-related red man syndrome [S1]",
    { citationCount: 1 },
  ),
  true,
  "linked flashcards are eligible",
);

// 12. Substantive cited answer with an initial caveat -> true.
assert.equal(
  quizEligibility(
    "The provided slides do not list the pediatric dose. However, vancomycin inhibits cell wall synthesis by binding D-Ala-D-Ala and requires AUC/MIC monitoring to reduce nephrotoxicity [S1].",
    { citationCount: 1 },
  ),
  true,
  "cited substantive explanation with an initial caveat is eligible",
);

console.log("Local quizEligibility heuristic checks passed (12/12 groups).");
