import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { PosTrade } from "./pos";
import { loadFinancePartners, loadMetalRates } from "./queries";
import { hasTool, tradeToolsOf } from "./tools";

/** What the POS needs for specialist trades. Nothing (and no query) when no tool is on. */
export async function loadPosTrade(ctx: AppContext): Promise<PosTrade | undefined> {
  const tools = tradeToolsOf(ctx.business);
  if (tools.length === 0) return undefined;
  const [partners, rates] = await Promise.all([
    hasTool(tools, "finance") ? loadFinancePartners(ctx) : Promise.resolve([]),
    hasTool(tools, "jewellery") ? loadMetalRates(ctx) : Promise.resolve([]),
  ]);
  return { tools, partners, rates };
}
