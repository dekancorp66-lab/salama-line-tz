import { Injectable } from "@nestjs/common";
import {
  AnswerGenerationService,
  GeneratedAnswer,
} from "./answer-generation.service";
import { KnowledgeLoaderService } from "./knowledge/knowledge-loader.service";
import { KnowledgeRetrievalService } from "./knowledge/knowledge-retrieval.service";
import { AiScopePolicyService } from "./ai-scope-policy.service";
import { ConversationTurnDto } from "./dto/ask-ai.dto";

type Language = "sw" | "en";
type Jurisdiction = "MAINLAND_TANZANIA" | "ZANZIBAR";
type AgeGroup = "UNDER_18" | "AGE_18_35" | "AGE_35_45" | "AGE_45_PLUS";

const FOLLOW_UP_PATTERN =
  /^(?:and\b|also\b|but\b|then\b|so\b|na\b|pia\b|na\s+je\b|vipi\s+kuhusu\b|kwa\s+nini\s+hivyo\b|what\s+if\b|what\s+about\b|how\s+about\b|why\s+is\s+that\b|why\s+does\s+that\b|could\s+you\s+explain\b|can\s+you\s+explain\b|what\s+should\b|how\s+can\s+i\s+help\b|does\s+that\b|would\s+that\b|is\s+that\b|na\s+akisema\b|akikataa\b|akikubali\b)/i;

@Injectable()
export class AiService {
  constructor(
    private readonly loader: KnowledgeLoaderService,
    private readonly retrieval: KnowledgeRetrievalService,
    private readonly generation: AnswerGenerationService,
    private readonly scopePolicy: AiScopePolicyService,
  ) {}

  health() {
    const records = this.loader.count();
    return {
      status: records > 0 ? "ok" : "unavailable",
      service: "SalamaLine AI",
      knowledgeBase: { loaded: records > 0, records },
      answerGeneration: {
        mode: this.generation.providerMode(),
      },
    };
  }

  async ask(
    question: string,
    requestedLanguage?: Language,
    context: ConversationTurnDto[] = [],
    requestedJurisdiction?: Jurisdiction,
    requestedAgeGroup?: AgeGroup,
  ) {
    question = this.redact(question);
    // Only the immediately preceding turns are needed to resolve a follow-up,
    // and every turn is redacted before it reaches retrieval or the provider.
    const recentContext = context
      .slice(-6)
      .map((turn) => ({ role: turn.role, content: this.redact(turn.content) }))
      .filter((turn) => turn.content.trim());
    const topicQuestion = this.resolveFollowUp(question, recentContext);
    const detected =
      this.detectLanguage(question) || this.detectLanguageFromContext(recentContext);
    const language = requestedLanguage || detected;
    const safety = this.assessSafety(question);
    const jurisdiction =
      requestedJurisdiction ||
      this.detectJurisdiction(question) ||
      this.detectJurisdictionFromContext(recentContext);
    const ageGroup =
      requestedAgeGroup ||
      this.detectAgeGroup(question) ||
      this.detectAgeGroupFromContext(recentContext);
    // A wider candidate set lets the answer layer combine legal, constitutional,
    // WHO, Q&A and safeguarding evidence rather than returning one best hit.
    const retrieved = this.retrieval.search(topicQuestion, language, 18);
    const jurisdictionFiltered = jurisdiction
      ? retrieved.filter((item) => {
          const raw = String((item.record as Record<string, unknown>).jurisdiction || "").toUpperCase();
          const j = raw.replace(/[\s-]+/g, "_");
          const isMainland = j === "MAINLAND_TANZANIA" || j === "TANZANIA_MAINLAND";
          const isZanzibar = j === "ZANZIBAR";
          const isUnion = j === "BOTH" || j === "UNION_TANZANIA" || j === "UNITED_REPUBLIC_OF_TANZANIA" || j === "TANZANIA";
          if (!j) return true;
          if (isUnion) return true;
          if (jurisdiction === "MAINLAND_TANZANIA") return isMainland || isUnion;
          if (jurisdiction === "ZANZIBAR") return isZanzibar || isUnion;
          return true;
        })
      : retrieved;
    const evidence = jurisdictionFiltered.length > 0 ? jurisdictionFiltered : retrieved;
    const scope = this.scopePolicy.classify(topicQuestion, evidence);
    if (scope !== "relevant" && !safety.escalate) {
      return {
        ...this.scopeResponse(scope, language, safety),
        jurisdiction: jurisdiction ?? null,
        needsJurisdiction: false,
        ageGroup: ageGroup ?? null,
        needsAgeGroup: false,
      };
    }
    if (!jurisdiction && !safety.escalate && this.needsJurisdiction(topicQuestion)) {
      return this.jurisdictionPrompt(language, safety, ageGroup);
    }
    if (!ageGroup && !safety.escalate && this.needsJurisdiction(topicQuestion)) {
      return this.ageGroupPrompt(language, safety, jurisdiction);
    }
    const generated = await this.generation.generate(
      topicQuestion,
      language,
      evidence,
      this.loader.getSafetyRules(),
      recentContext,
      { jurisdiction: jurisdiction ?? undefined, ageGroup: ageGroup ?? undefined },
    );
    const answer = [
      generated.directAnswer,
      generated.explanation,
      generated.guidance,
    ]
      .filter((part) => typeof part === "string" && part.trim())
      .join("\n\n");

    return {
      answer,
      directAnswer: generated.directAnswer,
      explanation: generated.explanation,
      guidance: generated.guidance,
      legalReferences: generated.legalReferences,
      language,
      sources: generated.sources,
      status: generated.status,
      generatedBy: generated.generatedBy,
      jurisdiction: jurisdiction ?? null,
      needsJurisdiction: false,
      ageGroup: ageGroup ?? null,
      needsAgeGroup: false,
      safety: {
        escalate: safety.escalate,
        reason: safety.reason,
        humanSupportRecommended:
          safety.escalate || generated.status === "safety_guidance",
      },
    };
  }

  private scopeResponse(
    scope: "greeting" | "thanks" | "identity" | "clarify" | "out_of_scope",
    language: Language,
    safety: ReturnType<AiService["assessSafety"]>,
  ): Pick<
    GeneratedAnswer,
    | "directAnswer"
    | "explanation"
    | "guidance"
    | "legalReferences"
    | "sources"
    | "status"
    | "generatedBy"
  > & {
    answer: string;
    language: Language;
    safety: {
      escalate: boolean;
      reason: string;
      humanSupportRecommended: boolean;
    };
  } {
    const directAnswer = {
      greeting:
        language === "sw"
          ? "Habari! Naweza kusaidia kuhusu haki za watoto na wanawake, afya, elimu, sheria za Tanzania na usalama."
          : "Hello! I can help with children’s and women’s rights, health, education, Tanzanian law, and safety.",
      thanks:
        language === "sw"
          ? "Karibu. Nipo hapa kusaidia."
          : "You’re welcome. I’m here to help.",
      identity:
        language === "sw"
          ? "Mimi ni Msaidizi wa SalamaLine. Naweza kueleza kwa lugha rahisi kuhusu haki za watoto na wanawake, usalama na ulinzi, afya, elimu, pamoja na sheria na sera za Tanzania. Jibu langu si mbadala wa mtaalamu; huhitaji kushiriki jina au taarifa binafsi. Una swali gani?"
          : "I’m SalamaLine’s assistant. I can explain children’s and women’s rights, safety and protection, health, education, and Tanzanian laws and policies in plain language. I’m not a substitute for a trained professional, and you don’t need to share identifying details. What would you like help with?",
      clarify:
        language === "sw"
          ? "Naweza kusaidia. Tafadhali taja kidogo mada unayorejelea—kwa mfano haki, afya, elimu au usalama."
          : "I can help. Please briefly restate the topic you mean, such as rights, health, education, or safety.",
      out_of_scope:
        language === "sw"
          ? "SalamaLine inalenga haki za watoto na wanawake, afya, elimu, sheria na sera za Tanzania, pamoja na usalama na huduma za msaada zilizothibitishwa. Siwezi kusaidia ombi lisilohusiana na mada hizo."
          : "SalamaLine focuses on children’s and women’s rights, health, education, Tanzanian laws and policies, and safeguarding or verified support services. I can’t help with requests unrelated to those topics.",
    }[scope];
    const answered =
      scope === "greeting" || scope === "thanks" || scope === "identity";
    return {
      answer: directAnswer,
      directAnswer,
      explanation: "",
      guidance: undefined,
      legalReferences: [],
      language,
      sources: [],
      status: answered ? "answered" : "no_reliable_answer",
      generatedBy: "grounded_fallback",
      safety: {
        escalate: safety.escalate,
        reason: safety.reason,
        humanSupportRecommended: safety.escalate,
      },
    };
  }

  /**
   * Follow-ups such as "what if she is 14?" are meaningless on their own. When
   * the client supplies recent turns, borrow the subject from the last user
   * turn so retrieval and intent detection answer the question actually being
   * asked. Without history the original question is kept, which preserves the
   * assistant's "please restate the topic" behaviour.
   */
  private resolveFollowUp(
    question: string,
    context: Array<{ role: "user" | "assistant"; content: string }>,
  ): string {
    if (!FOLLOW_UP_PATTERN.test(question.trim())) return question;
    const userTurns = context
      .filter((turn) => turn.role === "user" && turn.content.trim())
      .slice(-4);
    if (!userTurns.length) return question;
    // Skip earlier follow-ups until the last self-contained question so a chain
    // like "what if she is 14?" → "and if she is 16?" keeps the original topic.
    let anchor = -1;
    for (let i = userTurns.length - 1; i >= 0; i -= 1) {
      if (!FOLLOW_UP_PATTERN.test(userTurns[i].content.trim())) {
        anchor = i;
        break;
      }
    }
    const relevant = anchor >= 0 ? userTurns.slice(anchor) : userTurns;
    const combined = `${relevant.map((turn) => turn.content).join(" ")} ${question}`.trim();
    return combined.slice(0, 1800);
  }

  private detectLanguageFromContext(
    context: Array<{ role: "user" | "assistant"; content: string }>,
  ): Language {
    const lastUser = [...context]
      .reverse()
      .find((turn) => turn.role === "user" && turn.content.trim());
    return (lastUser && this.detectLanguage(lastUser.content)) || "en";
  }

  private redact(question: string): string {
    return question
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted]")
      .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, "[redacted]")
      .replace(
        /\b(my name is|jina langu ni|ninaitwa)\s+[\p{L}'-]+(?:\s+[\p{L}'-]+){0,2}/giu,
        "$1 [redacted]",
      )
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, 1200);
  }

  private detectLanguage(question: string): Language | undefined {
    const swWords =
      /\b(nina|nini|vipi|je|msaada|mtoto|ukatili|sheria|nawezaje|tafadhali|wapi|yangu|kwangu|ukeketaji|haki|elimu|ndoa|katiba|asante|shukrani|unaitwa|jitambulishe|wewe|jina|nani)\b/i;
    if (
      swWords.test(question) ||
      /^\s*(habari|hujambo|mambo)\b/i.test(question)
    )
      return "sw";
    if (/\b(the|what|why|how|can|could|should|would|where|when|who|hello|thanks|please|child|rights?|education|health|law|constitution)\b/i.test(question))
      return "en";
    return undefined;
  }

  private needsJurisdiction(question: string): boolean {
    // Ask for location before jurisdiction-sensitive rights/legal guidance.
    // Generic education/health-information intents can be answered safely, but
    // when the user mentions legal/reporting/marriage/property/work processes we
    // should confirm Mainland vs Zanzibar first.
    const q = question.toLocaleLowerCase();
    const jurisdictionSensitive =
      /\b(law|legal|court|police|report|sue|claim|divorce|marriage|marry|custody|inheritance|land|property|employment|fired|dismissed|salary|wages|contract|alimony|maintenance|dowry|bride price|will|probate|certificate|visa|permit|right|rights)\b/i.test(
        q,
      ) ||
      /\b(sheria|mahakama|polisi|ripoti|kesi|talaka|ndoa|kuoa|kuolewa|mirathi|urithi|ardhi|mali|kazi|ajira|kuachishwa|mshahara|mkataba|haki|stahiki|malezi|ulinzi wa mtoto)\b/i.test(
        q,
      ) ||
      /zanzibar|mainland|bara/i.test(q);
    return jurisdictionSensitive;
  }

  private detectJurisdiction(text: string): Jurisdiction | undefined {
    const q = text.toLocaleLowerCase();
    if (/\b(zanzibar|zanzibari|unguja|pemba|visiwa vya zanzibar)\b/i.test(q))
      return "ZANZIBAR";
    if (
      /\b(mainland|tanzania mainland|mainland tanzania|bara|tanzania bara|bara ya tanzania)\b/i.test(
        q,
      )
    )
      return "MAINLAND_TANZANIA";
    return undefined;
  }

  private detectJurisdictionFromContext(
    context: Array<{ role: "user" | "assistant"; content: string }>,
  ): Jurisdiction | undefined {
    for (let i = context.length - 1; i >= 0; i -= 1) {
      const turn = context[i];
      if (turn.role !== "user") continue;
      const found = this.detectJurisdiction(turn.content);
      if (found) return found;
    }
    return undefined;
  }

  private detectAgeGroup(text: string): AgeGroup | undefined {
    const q = text.toLocaleLowerCase();
    // Explicit group labels
    if (/\b(under\s*18|chini ya\s*(miaka\s*)?18|below\s*18|mtoto)\b/i.test(q)) return "UNDER_18";
    if (/\b(45\+|zaidi ya\s*45|above\s*45|over\s*45|mzee)\b/i.test(q)) return "AGE_45_PLUS";
    if (/\b(35\s*[-–to]\s*45|36\s*[-–to]\s*45|mzazi)\b/i.test(q)) return "AGE_35_45";
    if (/\b(18\s*[-–to]\s*35|kijana)\b/i.test(q)) return "AGE_18_35";
    // Age numbers (best-effort; do not store, only classify)
    const m = q.match(/\b(?:umri|age|miaka)\s*(?:wa\s*)?(\d{1,2})\b|\b(\d{1,2})\s*(?:years?\s*old|miaka)\b/i);
    const n = m ? Number(m[1] || m[2]) : NaN;
    if (Number.isFinite(n) && n > 0 && n < 120) {
      if (n < 18) return "UNDER_18";
      if (n <= 35) return "AGE_18_35";
      if (n <= 45) return "AGE_35_45";
      return "AGE_45_PLUS";
    }
    return undefined;
  }

  private detectAgeGroupFromContext(
    context: Array<{ role: "user" | "assistant"; content: string }>,
  ): AgeGroup | undefined {
    for (let i = context.length - 1; i >= 0; i -= 1) {
      const turn = context[i];
      if (turn.role !== "user") continue;
      const found = this.detectAgeGroup(turn.content);
      if (found) return found;
    }
    return undefined;
  }

  private jurisdictionPrompt(
    language: Language,
    safety: ReturnType<AiService["assessSafety"]>,
    ageGroup?: AgeGroup,
  ) {
    const directAnswer =
      language === "sw"
        ? "Kabla sijajibu, tafadhali niambie uko wapi ili nikupatie taarifa sahihi: uko Tanzania Bara au Zanzibar?"
        : "Before I answer, please tell me where you are so I can give you the right information: are you in Mainland Tanzania or Zanzibar?";
    const explanation =
      language === "sw"
        ? "Sheria na taratibu zinaweza kutofautiana kati ya Tanzania Bara na Zanzibar. Ukichagua eneo lako, nitakupa jibu linaloendana na eneo hilo."
        : "Laws and procedures can differ between Mainland Tanzania and Zanzibar. Once you choose your location, I can give an answer that fits that location.";
    return {
      answer: `${directAnswer}\n\n${explanation}`,
      directAnswer,
      explanation,
      guidance:
        language === "sw"
          ? "Chagua: Tanzania Bara au Zanzibar."
          : "Choose: Mainland Tanzania or Zanzibar.",
      legalReferences: [],
      language,
      sources: [],
      status: "answered" as const,
      generatedBy: "grounded_fallback" as const,
      jurisdiction: null,
      needsJurisdiction: true,
      ageGroup: ageGroup ?? null,
      needsAgeGroup: false,
      safety: {
        escalate: safety.escalate,
        reason: safety.reason,
        humanSupportRecommended: safety.escalate,
      },
    };
  }

  private ageGroupPrompt(
    language: Language,
    safety: ReturnType<AiService["assessSafety"]>,
    jurisdiction?: Jurisdiction,
  ) {
    const directAnswer =
      language === "sw"
        ? "Ili nikupatie jibu sahihi kama mwanasheria, tafadhali chagua kundi lako la umri."
        : "So I can give you the right legal guidance, please choose your age group.";
    const explanation =
      language === "sw"
        ? "Haki na ulinzi unaweza kutofautiana kulingana na umri (mfano: mtoto chini ya miaka 18, kijana 18–35, 35–45, au 45+). Sitahitaji jina lako au taarifa binafsi."
        : "Rights and protections can differ by age (for example: under 18, 18–35, 35–45, or 45+). I do not need your name or personal details.";
    return {
      answer: `${directAnswer}\n\n${explanation}`,
      directAnswer,
      explanation,
      guidance:
        language === "sw"
          ? "Chagua kundi la umri: Chini ya 18, 18–35, 35–45, au 45+."
          : "Choose an age group: Under 18, 18–35, 35–45, or 45+.",
      legalReferences: [],
      language,
      sources: [],
      status: "answered" as const,
      generatedBy: "grounded_fallback" as const,
      jurisdiction: jurisdiction ?? null,
      needsJurisdiction: false,
      ageGroup: null,
      needsAgeGroup: true,
      safety: {
        escalate: safety.escalate,
        reason: safety.reason,
        humanSupportRecommended: safety.escalate,
      },
    };
  }

  private assessSafety(question: string) {
    const text = question.toLocaleLowerCase();
    const urgentPatterns = [
      /\b(niko|upo|yuko)\s+(kwenye\s+)?hatari\b/,
      /\b(anani|wanani)?tishia\b/,
      /\b(amenipiga|ananipiga|anapiga)\b/,
      /\b(i am|someone is|they are)\s+(in\s+)?immediate danger\b/,
      /\b(being|is)\s+(hurt|attacked|threatened)\b/,
      /\b(right now|immediate danger|in danger now)\b/,
      /\bsexual assault happening now\b/,
    ];
    const escalate = urgentPatterns.some((pattern) => pattern.test(text));
    return {
      escalate,
      reason: escalate ? "possible_immediate_safety_risk" : "standard",
    };
  }
}
