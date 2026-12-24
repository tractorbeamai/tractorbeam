export async function extract(text: string): Promise<{ direction: "up" | "down" | "flat" }> {
  console.error("extract:", text);
  return { direction: text.includes("up") ? "up" : text.includes("down") ? "down" : "flat" };
}
