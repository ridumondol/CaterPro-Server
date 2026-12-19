import { env } from "../config/env.js";
import type {
  AiAssistantResult,
  AiAssistantService,
  AiGenerator,
} from "../domain/services.js";
import type { PackageDocument } from "../domain/types.js";
import { AppError } from "../utils/AppError.js";
import { toId } from "../domain/serialize.js";

function extractNumber(message: string, pattern: RegExp): number | null {
  const match = message.match(pattern);
  if (!match?.[1]) return null;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

function fallbackRecommendations(
  message: string,
  packages: PackageDocument[]
): string[] {
  const guests = extractNumber(message, /(\d[\d,]*)\s*(?:guests?|people|persons?)/i);
  const budget = extractNumber(message, /(\d[\d,]*)\s*(?:bdt|tk|taka)/i);

  const suitable = packages.filter((item) => {
    if (guests && item.minimumGuests > guests) return false;
    if (budget && guests && item.pricePerPerson * guests > budget) return false;
    if (budget && !guests && item.pricePerPerson > budget) return false;
    return true;
  });

  return (suitable.length ? suitable : packages)
    .slice()
    .sort((a, b) => a.pricePerPerson - b.pricePerPerson)
    .slice(0, 3)
    .map((item) => toId(item._id));
}

export class GeminiGenerator implements AiGenerator {
  isConfigured(): boolean {
    return Boolean(env.geminiApiKey);
  }

  async generate(prompt: string): Promise<string> {
    if (!this.isConfigured()) {
      throw new AppError(503, "CaterPro Assistant is not configured", "AI_NOT_CONFIGURED");
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.geminiModel)}:generateContent`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": env.geminiApiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: "You are CaterPro Assistant, a concise catering advisor. Never invent package prices, menu items, or availability. Use only the supplied package data and say so when no suitable option exists." }],
          },
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 700 },
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(502, "CaterPro Assistant is unavailable right now", "AI_PROVIDER_ERROR");
    }

    const payload = (await response.json().catch(() => ({}))) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string };
    };
    const text = payload.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("\n")
      .trim();

    if (response.status === 429) {
      throw new AppError(429, "CaterPro Assistant is busy right now. Please try again in a moment.", "AI_RATE_LIMITED");
    }
    if (response.status === 401 || response.status === 403) {
      throw new AppError(502, "CaterPro Assistant authentication failed", "AI_AUTH_ERROR");
    }
    if (!response.ok || !text) {
      throw new AppError(502, "CaterPro Assistant could not generate a response", "AI_PROVIDER_ERROR");
    }
    return text;
  }
}

export class GroundedAiAssistant implements AiAssistantService {
  constructor(private readonly generator: AiGenerator & { isConfigured?: () => boolean } = new GeminiGenerator()) {}

  async answer(message: string, packages: PackageDocument[]): Promise<AiAssistantResult> {
    if (this.generator.isConfigured && !this.generator.isConfigured()) {
      throw new AppError(503, "CaterPro Assistant is not configured", "AI_NOT_CONFIGURED");
    }

    const grounded = packages.filter(
      (item) => item.isActive !== false && item.isArchived !== true && item.isAvailable !== false
    );
    if (grounded.length === 0) {
      return {
        answer:
          "There are no published catering packages available right now, so I cannot recommend one. Please check the catalogue again later.",
        packageIds: [],
        groundedPackageIds: [],
      };
    }

    const context = grounded.map((item) => ({
      id: toId(item._id),
      name: item.name,
      category: item.categoryName,
      pricePerPerson: item.pricePerPerson,
      minimumGuests: item.minimumGuests,
      menu: item.menuItems.map((menu) => `${menu.name} (${menu.category})`),
      additionalInformation: item.additionalInformation,
      business: item.manager?.businessName ?? "",
    }));
    const prompt = [
      "Customer request:",
      message,
      "",
      "Available published packages (JSON):",
      JSON.stringify(context),
      "",
      "Reply with JSON: {\"answer\":\"...\",\"packageIds\":[\"...\"]}. packageIds must only contain IDs from the supplied data. Explain prices using the exact supplied numbers.",
    ].join("\n");

    const raw = await this.generator.generate(prompt);
    let answer = raw;
    let ids: string[] = [];

    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as { answer?: unknown; packageIds?: unknown };
        if (typeof parsed.answer === "string" && parsed.answer.trim()) answer = parsed.answer.trim();
        if (Array.isArray(parsed.packageIds)) {
          ids = parsed.packageIds.filter((id): id is string => typeof id === "string");
        }
      } catch {
        answer = raw;
      }
    }

    const allowed = new Set(grounded.map((item) => toId(item._id)));
    const packageIds = ids.filter((id) => allowed.has(id));
    if (packageIds.length === 0) packageIds.push(...fallbackRecommendations(message, grounded));

    return {
      answer,
      packageIds: [...new Set(packageIds)].slice(0, 3),
      groundedPackageIds: [...allowed],
    };
  }
}

export const geminiGenerator = new GeminiGenerator();
export const aiAssistantService = new GroundedAiAssistant(geminiGenerator);
