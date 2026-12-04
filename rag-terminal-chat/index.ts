import * as fs from "node:fs";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI(); // Reads GEMINI_API_KEY from env
const EMBED_MODEL = "gemini-embedding-001";
const CHAT_MODEL = "gemini-3.5-flash-lite";
const MEMORY_FILE = "./memory.json";

interface MemoryRecord {
  id: string;
  source: "knowledge" | "conversation";
  text: string;
  vector: number[];
  timestamp: string;
}

// 1. Cosine Similarity Math
function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

// 2. Embed text using gemini-embedding-001
async function embedText(
  text: string,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY"
): Promise<number[]> {
  const res = await ai.models.embedContent({
    model: EMBED_MODEL,
    contents: text,
    config: { taskType },
  });
  return res.embeddings![0].values!;
}

// 3. Load or Seed Local Vector Store (Saves Free-Tier Quota)
async function loadOrInitMemory(): Promise<MemoryRecord[]> {
  if (fs.existsSync(MEMORY_FILE)) {
    return JSON.parse(fs.readFileSync(MEMORY_FILE, "utf-8"));
  }

  console.log("Seeding initial knowledge base into memory.json...");
  const seedDocs = [
    "Project Stack: Node.js, TypeScript, @google/genai SDK, and local JSON vector storage.",
    "Rate Limit Best Practice: Cache embeddings locally on disk so static documents are only embedded once.",
    "Cosine Similarity measures the angle between two vectors: 1.0 means identical meaning, 0.0 means unrelated.",
  ];

  // Batch embed all seed docs in 1 API request
  const res = await ai.models.embedContent({
    model: EMBED_MODEL,
    contents: seedDocs,
    config: { taskType: "RETRIEVAL_DOCUMENT" },
  });

  const records: MemoryRecord[] = seedDocs.map((text, idx) => ({
    id: `seed-${idx + 1}`,
    source: "knowledge",
    text,
    vector: res.embeddings![idx].values!,
    timestamp: new Date().toISOString(),
  }));

  fs.writeFileSync(MEMORY_FILE, JSON.stringify(records, null, 2));
  return records;
}

function saveMemory(records: MemoryRecord[]) {
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(records, null, 2));
}

// 4. Main Terminal RAG Loop
async function main() {
  const rl = readline.createInterface({ input, output });
  let memory = await loadOrInitMemory();
  const recentTurns: string[] = [];

  console.log(`\nLoaded ${memory.length} memory vectors.`);
  console.log("Commands: '/add <fact>' to teach new knowledge, 'exit' to quit.\n");

  try {
    while (true) {
      const userQuery = (await rl.question("You: ")).trim();
      if (!userQuery) continue;
      if (userQuery.toLowerCase() === "exit") break;

      // Allow adding custom knowledge chunks on the fly
      if (userQuery.startsWith("/add ")) {
        const fact = userQuery.slice(5).trim();
        const vec = await embedText(fact, "RETRIEVAL_DOCUMENT");
        memory.push({
          id: `doc-${Date.now()}`,
          source: "knowledge",
          text: fact,
          vector: vec,
          timestamp: new Date().toISOString(),
        });
        saveMemory(memory);
        console.log(`Saved & embedded new fact (${vec.length} dims).\n`);
        continue;
      }

      // A. Embed the incoming query
      const queryVector = await embedText(userQuery, "RETRIEVAL_QUERY");

      // B. Score every stored vector and rank top 3
      const scored = memory
        .map((item) => ({
          ...item,
          score: cosineSimilarity(queryVector, item.vector),
        }))
        .sort((a, b) => b.score - a.score);

      const topMatches = scored.slice(0, 3);

      // Display similarity analysis in terminal
      console.log("\n--- Similarity Analysis (Top 3 Matches) ---");
      for (const m of topMatches) {
        const preview = m.text.replace(/\n/g, " ").slice(0, 65);
        console.log(`[${m.score.toFixed(4)}] (${m.source}) ${preview}...`);
      }
      console.log("-------------------------------------------\n");

      // C. Build RAG-augmented prompt
      const retrievedContext = topMatches
        .filter((m) => m.score > 0.45) // Filter out completely unrelated noise
        .map((m) => `- [${m.source}] ${m.text}`)
        .join("\n");

      const prompt = `
Retrieved Memory & Knowledge:
${retrievedContext || "No relevant past context found."}

Recent Immediate Turns:
${recentTurns.slice(-2).join("\n") || "None"}

Current User Question:
${userQuery}
`.trim();

      // D. Stream answer from Gemini
      process.stdout.write("AI: ");
      const stream = await ai.models.generateContentStream({
        model: CHAT_MODEL,
        contents: prompt,
        config: {
          systemInstruction:
            "You are a helpful AI assistant with semantic long-term memory. Use the retrieved context when relevant, and be concise.",
        },
      });

      let fullReply = "";
      for await (const chunk of stream) {
        const token = chunk.text ?? "";
        process.stdout.write(token);
        fullReply += token;
      }
      console.log("\n");

      // E. Save this turn into short-term buffer + long-term vector memory
      const turnSummary = `User asked: "${userQuery}" | Assistant answered: "${fullReply.trim()}"`;
      recentTurns.push(turnSummary);

      const turnVector = await embedText(turnSummary, "RETRIEVAL_DOCUMENT");
      memory.push({
        id: `chat-${Date.now()}`,
        source: "conversation",
        text: turnSummary,
        vector: turnVector,
        timestamp: new Date().toISOString(),
      });
      saveMemory(memory);
    }
  } finally {
    rl.close();
  }
}

main();