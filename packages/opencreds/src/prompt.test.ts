import { describe, expect, it } from "vitest";
import { promptNewSecret } from "./prompt.js";

function script(...answers: string[]) {
  const said: string[] = [];
  return {
    said,
    io: {
      ask: async () => {
        if (!answers.length) throw new Error("unexpected prompt");
        return answers.shift()!;
      },
      say: (line: string) => void said.push(line)
    },
    left: () => answers.length
  };
}

describe("promptNewSecret", () => {
  it("asks again after a mismatch or an empty entry, and takes the pair that agrees", async () => {
    const s = script("one", "two", "", "good", "good");
    await expect(promptNewSecret("New: ", "Repeat: ", { ...s.io, interactive: true })).resolves.toBe("good");
    expect(s.said).toHaveLength(2);
    expect(s.said[0]).toContain("did not match");
    expect(s.said.join(" ")).not.toMatch(/one|two,/);
    expect(s.left()).toBe(0);
  });

  it("fails at once when nobody is there to answer again", async () => {
    const s = script("one", "two");
    await expect(promptNewSecret("New: ", "Repeat: ", { ...s.io, interactive: false })).rejects.toThrow("did not match");
  });
});
