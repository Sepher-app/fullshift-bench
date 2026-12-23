import { createInterface } from 'node:readline';

// Asks questions on the given streams. Readline prints the question itself, so it stays on the screen.
export function terminalAsk({ input, output }) {
  const readline = createInterface({ input, output, terminal: true });
  let hidden = false;
  const write = readline._writeToOutput.bind(readline);
  // While hidden, only the question is written, never what was typed.
  readline._writeToOutput = (text) => {
    if (!hidden) return write(text);
    const prompt = readline.getPrompt();
    if (prompt && String(text).startsWith(prompt)) return write(prompt);
    return undefined;
  };
  const question = (text, secret) =>
    new Promise((resolve) => {
      const ended = () => {
        hidden = false;
        resolve(undefined);
      };
      readline.once('close', ended);
      hidden = secret;
      readline.question(text, (answer) => {
        readline.off('close', ended);
        hidden = false;
        if (secret) output.write('\n');
        resolve(answer);
      });
    });
  return {
    ask: (text) => question(text, false),
    askHidden: (text) => question(text, true),
    readline,
    close: () => readline.close(),
  };
}
