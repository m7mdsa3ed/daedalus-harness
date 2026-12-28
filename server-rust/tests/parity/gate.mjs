/** The file that lets an agent past `turn.gate(name)`. A gate may be named after a whole message. */
export const gateFile = (name) => `gate-${name.replace(/\W+/g, "_")}`;
