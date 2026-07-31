/**
 * The graph, as a CSS Grid to the right of the buffer.
 *
 * No layout pass is needed and none should be added: nodes are addressed by fixed grid
 * slot, so placement is grid cells and nothing else (DESIGN.md §10). SVG edges and
 * modifier-hold disclosure are issue #7.
 *
 * The cells are built once and only ever have their contents swapped, which makes the
 * rule they exist to enforce structural rather than remembered: **a slot is a place.**
 * An empty slot renders as an empty slot — dimmed, showing its key, holding its
 * column — and is never back-filled by the next branch along, because that would move
 * a key's meaning and take muscle memory with it.
 *
 * An unexpanded branch shows `…`, never its raw opening token. Model tokens are
 * subword fragments (`bec`, `ause`) and putting one on screen would defeat the point
 * of a glanceable overlay, so a node has no visible text until it has a phrase.
 *
 * A cell holds one hop, and a press commits every home-row cell to its left as well. That
 * path is legible because it is *adjacent* — reading left to right along the rows is the
 * whole of the isomorphism, and the SVG edges of #7 are what will make it unambiguous
 * where a row's cells belong to different paths.
 *
 * A node renders only what it would still insert. What the user has already typed of it
 * is at the caret in real text, so repeating it in the slot would read as a promise to
 * type it twice — except where it sits mid-word, which `carried` shows dimmed so the
 * label stays a whole word rather than the fragment the model actually produced.
 */
import { GRID_ROWS, glyphForCode, codeForSlot, slotKey } from '../graph/keymap.ts';
import type { GraphSnapshot, Slot } from '../graph/types.ts';

interface Cell {
  el: HTMLDivElement;
  carried: HTMLSpanElement;
  label: HTMLSpanElement;
}

export class GraphView {
  private readonly el: HTMLDivElement;
  private readonly cells = new Map<string, Cell>();

  constructor(root: HTMLElement, depth: number) {
    this.el = document.createElement('div');
    this.el.className = 'graph';
    this.el.style.setProperty('--graph-depth', String(depth));
    this.el.setAttribute('aria-label', 'Candidate continuations');

    for (const row of GRID_ROWS) {
      for (let column = 1; column <= depth; column++) {
        const slot: Slot = { depth: column, row };
        const cell = buildCell(slot);
        this.cells.set(slotKey(slot), cell);
        this.el.append(cell.el);
      }
    }

    root.append(this.el);
  }

  /**
   * `stale` means the tree describes a prefix the buffer no longer has, which after
   * filtering means the user typed something none of its branches continue, or edited
   * behind the caret. The nodes stay on screen — blanking the graph on every keystroke
   * is the passive-autocomplete flicker the project exists to avoid — but they are
   * marked, and the store refuses their hotkeys, so nothing here can commit text the
   * user isn't looking at.
   *
   * A branch the typing filtered away is simply absent from the snapshot, so its slot
   * paints empty. Nothing here compacts or reflows around it: an empty slot holds its
   * place (DESIGN.md §10).
   */
  render(snapshot: GraphSnapshot, stale: boolean): void {
    this.el.dataset['stale'] = String(stale);
    this.el.dataset['empty'] = String(snapshot.empty);

    for (const cell of this.cells.values()) {
      cell.el.dataset['state'] = 'empty';
      cell.carried.textContent = '';
      cell.label.textContent = '';
    }

    for (const node of snapshot.nodes) {
      const cell = this.cells.get(slotKey(node.slot));
      if (!cell) continue;

      cell.el.dataset['state'] = node.status;
      cell.carried.textContent = node.carried;
      cell.label.textContent = node.status === 'ready' ? node.label : '…';
    }
  }
}

function buildCell(slot: Slot): Cell {
  const el = document.createElement('div');
  el.className = 'slot';
  el.dataset['row'] = slot.row;
  el.dataset['depth'] = String(slot.depth);
  el.dataset['state'] = 'empty';

  const code = codeForSlot(slot);
  const key = document.createElement('kbd');
  key.className = 'slot__key';
  key.textContent = code ? `⌥${glyphForCode(code)}` : '';

  const phrase = document.createElement('span');
  phrase.className = 'slot__phrase';

  const carried = document.createElement('span');
  carried.className = 'slot__carried';

  const label = document.createElement('span');
  label.className = 'slot__label';

  phrase.append(carried, label);
  el.append(key, phrase);

  return { el, carried, label };
}
