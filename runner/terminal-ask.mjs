import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';

// Asks questions on the given streams. Readline prints the question itself, so it stays on the screen.
// Nothing typed is remembered (historySize 0), and each hidden question gets its own interface that is
// closed after the answer, so no undo, redo or kill ring can bring a secret back.
// `readline` is one stable emitter that passes on the SIGINT (Ctrl+C) of whichever interface is open.
export function terminalAsk({ input, output }) {
  const readline = new EventEmitter();
  let current;
  let closed = false;

  const open = (hidden) => {
    const rl = createInterface({ input, output, terminal: true, historySize: 0 });
    rl.on('SIGINT', () => readline.emit('SIGINT'));
    if (hidden) {
      const write = rl._writeToOutput.bind(rl);
      // Only the question is written, never what was typed.
      rl._writeToOutput = (text) => {
        const prompt = rl.getPrompt();
        if (prompt && String(text).startsWith(prompt)) return write(prompt);
        return undefined;
      };
    }
    return rl;
  };

  const question = (text, secret) =>
    new Promise((resolve) => {
      if (closed) return resolve(undefined);
      if (current) current.close();
      const rl = open(secret);
      current = rl;
      const ended = () => resolve(undefined);
      rl.once('close', ended);
      rl.question(text, (answer) => {
        rl.off('close', ended);
        if (secret) {
          output.write('\n');
          rl.close();
          if (current === rl) current = open(false);
        }
        resolve(answer);
      });
    });

  current = open(false);
  return {
    ask: (text) => question(text, false),
    askHidden: (text) => question(text, true),
    readline,
    close: () => {
      closed = true;
      current?.close();
    },
  };
}
