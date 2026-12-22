import type {Provenance} from "@perry/review";

export interface ProviderObservation {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// One instance belongs to one review. Start an attempt immediately before
// sending a request; an unfinished attempt remains explicitly unknown.
export class ProviderUsage {
  private readonly attempts: (ProviderObservation | null)[] = [];

  begin(): (observation: ProviderObservation) => void {
    const index = this.attempts.push(null) - 1;
    let recorded = false;
    return observation => {
      if (recorded) return;
      recorded = true;
      this.attempts[index] = {
        model: typeof observation?.model === "string" && modelId.test(observation.model) ? observation.model : null,
        inputTokens: count(observation?.inputTokens) ? observation.inputTokens : null,
        outputTokens: count(observation?.outputTokens) ? observation.outputTokens : null,
      };
    };
  }

  snapshot(): {actualModel: string | null; usage: Provenance["usage"]} {
    const attempts = this.attempts;
    const first = attempts[0]?.model ?? null;
    const actualModel = first && attempts.every(item => item?.model === first) ? first : null;
    function sum(field: "inputTokens" | "outputTokens"): number | null {
      let total = 0, seen = false;
      for (const item of attempts) {
        const value = item?.[field];
        if (value == null) continue;
        seen = true;
        total += value;
        if (!Number.isSafeInteger(total)) return null;
      }
      return seen ? total : null;
    }
    const inputTokens = sum("inputTokens"), outputTokens = sum("outputTokens");
    if (inputTokens === null && outputTokens === null) return {actualModel, usage: null};
    const complete = attempts.every(item => item && item.inputTokens !== null && item.outputTokens !== null);
    return {actualModel, usage: {status: complete && inputTokens !== null && outputTokens !== null ? "reported" : "partial", inputTokens, outputTokens}};
  }
}
