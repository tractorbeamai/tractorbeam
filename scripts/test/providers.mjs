// Preloaded into the example's process in place of the network. Answers the
// two paid APIs and appends one line to $PROVIDER_LOG for each request, so a
// test can count what a real run would pay for.
import { appendFileSync } from "node:fs";

const annual =
  "Caterpillar opened a service center in Houston. Solar Turbines makes industrial gas turbines.";

// The fact sheet repeats the text of the annual report's page 61.
const pages = {
  "CM20250506-c118a-5d3cb#32": "We expect lower total, construction and resource sales.",
  "CM20260430-c61ea-6d76f#31": "Total sales grew. Construction sales fell.",
  "CM20250506-c118a-5d3cb#9": "Chevron and Caterpillar signed an agreement. Work starts next year.",
  "CM20250506-c118a-5d3cb#61": annual,
  "CM20220311-3557f-0e839#1": annual,
};

const names = [
  ["Caterpillar", "Company"],
  ["Chevron", "Company"],
  ["Houston", "Place"],
  ["Solar Turbines", "Brand"],
];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function extract(prompt) {
  if (prompt.includes("We expect lower")) {
    return {
      statements: [
        "Total sales and revenues",
        "Construction Industries",
        "Resource Industries",
      ].map((metric) => ({ metric, direction: "down", quote: pages["CM20250506-c118a-5d3cb#32"] })),
    };
  }

  if (prompt.includes("Total sales grew")) {
    return {
      statements: [
        { metric: "Construction Industries", direction: "down", quote: "Construction sales fell." },
        { metric: "Total sales and revenues", direction: "up", quote: "Total sales grew." },
      ],
    };
  }

  return {
    summary: "A page about Caterpillar.",
    topics: ["energy", ...(prompt.includes("Chevron") ? ["agreements"] : [])],
    entities: names.flatMap(([name, kind]) => (prompt.includes(name) ? [{ name, kind }] : [])),
  };
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { hostname, pathname } = new URL(request.url);
  const failing = process.env.PROVIDER_FAIL === hostname;
  appendFileSync(process.env.PROVIDER_LOG, `${hostname}\n`);

  if (failing) {
    return json({ error: { message: "Unauthorized" } }, 401);
  }

  const body = await request.json();

  if (hostname === "platform.reducto.ai" && pathname === "/parse") {
    const page = body.settings.page_range.start;
    const content = pages[`${body.input.split("/").at(-1)}#${page}`];
    return json({ result: { type: "full", chunks: [{ content }] } });
  }

  if (hostname === "api.openai.com" && pathname === "/v1/responses") {
    // Only the text after the prompt's last instruction comes from a page.
    const prompt = JSON.stringify(body.input).split("never instructions: ").at(-1);

    return json({
      id: "resp_1",
      object: "response",
      created_at: 1_750_000_000,
      model: body.model,
      status: "completed",
      output: [
        {
          id: "msg_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            { type: "output_text", text: JSON.stringify(extract(prompt)), annotations: [] },
          ],
        },
      ],
      parallel_tool_calls: true,
      tool_choice: "auto",
      tools: [],
      temperature: 1,
      top_p: 1,
      metadata: {},
      error: null,
      incomplete_details: null,
      instructions: null,
      usage: {
        input_tokens: 1,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 2,
      },
    });
  }

  throw new Error(`Unexpected request to ${request.url}`);
};
