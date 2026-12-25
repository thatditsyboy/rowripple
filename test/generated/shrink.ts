import type { Story } from './story.ts';

/** Leaves out as many tables and steps as it can while `fails` still says yes, within `budget` tries. */
export async function shrink(story: Story, fails: (story: Story) => Promise<boolean>, budget: number): Promise<Story> {
  let left = budget;
  let best = story;
  for (let size = Math.ceil(story.steps.length / 2); size >= 1 && left > 0;) {
    let shorter = false;
    for (const part of ['steps', 'tables'] as const) {
      for (let from = 0; from < best[part].length && left > 0;) {
        const attempt = { ...best, [part]: best[part].toSpliced(from, size) };
        left--;
        if (await fails(attempt)) { best = attempt; shorter = true; } else from += size;
      }
    }
    if (size > 1) size = Math.floor(size / 2);
    else if (!shorter) break;
  }
  return best;
}
