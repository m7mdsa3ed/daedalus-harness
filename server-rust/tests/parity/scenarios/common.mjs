/** What more than one area's scenarios are written with. */

export const text = (words) => ({ type: "text", text: words });

export function expect(what, holds) {
  if (!holds) throw new Error(`expected ${what}`);
}

/** Each turn waits for a gate named after its message, then says what it did. A server may add lines of its own. */
export const gated = {
  prompt: async (turn, words) => {
    const [said] = words.split("\n");
    await turn.gate(said);
    turn.say(`Did ${said}. `);
  },
};
