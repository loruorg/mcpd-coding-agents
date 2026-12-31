import { setTimeout as sleep } from 'node:timers/promises'
import { spawn } from '@lydell/node-pty'
import headless from '@xterm/headless'

const COLS = 150
const ROWS = 45

/**
 * Runs a program in a terminal that nobody sees.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string | undefined> }} options
 */
export const openTerminal = (file, args, options) => {
  const screen = new headless.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
  const program = spawn(file, args, { ...options, name: 'xterm-256color', cols: COLS, rows: ROWS })
  const ended = new Promise((resolve) => program.onExit(resolve))
  program.onData((data) => screen.write(data))
  // The program asks the terminal what it can do, and waits for the answer.
  screen.onData((data) => program.write(data))

  const read = () => {
    const { active } = screen.buffer
    const lines = Array.from({ length: ROWS }, (_, row) => active.getLine(active.baseY + row))
    return lines.map((line) => line?.translateToString(true) ?? '').join('\n')
  }

  return {
    read,
    /** @param {string} keys */
    press: (keys) => program.write(keys),
    /** @param {string} words */
    see: async (words) => {
      for (let n = 0; n < 60; n += 1) {
        if (read().includes(words)) return
        await sleep(1_000)
      }
      throw new Error(`The screen does not show "${words}".`)
    },
    close: async () => {
      program.kill()
      await ended
    },
  }
}
