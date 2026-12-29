import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { CdkDrag, CdkDragHandle, CdkDropList, moveItemInArray } from '@angular/cdk/drag-drop';
import { Settings } from '../../../core/settings';
import type { Block, Cue } from '@workout/ride';

@Component({
  selector: 'ride-builder',
  imports: [CdkDropList, CdkDrag, CdkDragHandle],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './builder.html',
  styleUrl: './builder.css'
})
export class Builder {
  private readonly settings = inject(Settings);
  readonly blocks = input.required<Block[]>();
  readonly changed = output<Block[]>();
  readonly active = signal(0);
  readonly unit = signal<'W' | '%FTP'>('W');

  private readonly past = signal<Block[][]>([]);
  private readonly future = signal<Block[][]>([]);
  readonly canUndo = computed(() => this.past().length > 0);
  readonly canRedo = computed(() => this.future().length > 0);

  readonly ftp = computed(() => Math.max(30, this.settings.value().ftp));
  readonly index = computed(() => Math.min(this.active(), Math.max(0, this.blocks().length - 1)));
  readonly selected = computed(() => this.blocks()[this.index()]);
  readonly max = computed(() => Math.max(1, ...this.blocks().map(b => Math.max(b.target, b.endTarget ?? 0))));
  readonly palette: Block[] = [
    { name: 'Warm up', target: 80, endTarget: 150, effort: false, seconds: 180 },
    { name: 'Steady', target: 150, effort: false, seconds: 120 },
    { name: 'Effort', target: 220, effort: true, seconds: 60 },
    { name: 'Recovery', target: 80, effort: false, seconds: 60 },
    { name: 'Ramp ↑', target: 120, endTarget: 220, effort: true, seconds: 120 },
    { name: 'Ramp ↓', target: 220, endTarget: 120, effort: true, seconds: 120 },
    { name: 'Free', target: 0, effort: false, seconds: 120 },
    { name: 'Cool down', target: 140, endTarget: 60, effort: false, seconds: 120 }
  ];
  readonly quickCues = ['Stay seated', 'Spin fast', 'Deep breath', 'All out!'];

  private commit(next: Block[]) {
    this.past.update(h => [...h.slice(-29), this.blocks().map(b => ({ ...b }))]);
    this.future.set([]);
    this.changed.emit(next);
  }

  undo() {
    const stack = this.past();
    if (!stack.length) return;
    const previous = stack[stack.length - 1];
    this.past.set(stack.slice(0, -1));
    this.future.update(f => [...f, this.blocks().map(b => ({ ...b }))]);
    this.changed.emit(previous);
  }

  redo() {
    const stack = this.future();
    if (!stack.length) return;
    const next = stack[stack.length - 1];
    this.future.set(stack.slice(0, -1));
    this.past.update(h => [...h, this.blocks().map(b => ({ ...b }))]);
    this.changed.emit(next);
  }

  displayPower(watts?: number): string | number {
    if (watts === undefined) return '';
    return this.unit() === '%FTP' ? Math.round((watts * 100) / this.ftp()) : watts;
  }

  parsePower(raw: string): number | undefined {
    if (raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) return undefined;
    return this.unit() === '%FTP' ? Math.round((n * this.ftp()) / 100) : Math.round(n);
  }

  add(block: Block) {
    const list = [...this.blocks()];
    list.splice(this.index() + 1, 0, { ...block });
    this.active.set(this.index() + 1);
    this.commit(list);
  }

  addRepeatGroup(repeats: number, onSec: number, offSec: number, onPower: number, offPower: number) {
    const count = Math.max(1, Math.min(20, Math.round(repeats)));
    const onSeconds = Math.max(10, Math.min(3600, Math.round(onSec)));
    const offSeconds = Math.max(10, Math.min(3600, Math.round(offSec)));
    const onW = this.parsePower(String(onPower)) ?? 200;
    const offW = this.parsePower(String(offPower)) ?? 100;
    const group: Block[] = Array.from({ length: count }, (_, i) => [
      { name: `Work ${i + 1}`, seconds: onSeconds, effort: true, target: onW },
      { name: `Rest ${i + 1}`, seconds: offSeconds, effort: false, target: offW }
    ]).flat();
    const list = [...this.blocks()];
    if (list.length + group.length > 500) return;
    const insertAt = list.length ? this.index() + 1 : 0;
    list.splice(insertAt, 0, ...group);
    this.active.set(insertAt);
    this.commit(list);
  }

  scaleDurations(factor: number) {
    if (!this.blocks().length) return;
    const scaled = this.blocks().map(b => ({
      ...b,
      seconds: Math.max(1, Math.min(21600, Math.round(b.seconds * factor)))
    }));
    const total = scaled.reduce((s, b) => s + b.seconds, 0);
    if (total > 21600) return;
    this.commit(scaled);
  }

  edit(patch: Partial<Block>) {
    this.commit(this.blocks().map((b, i) => i === this.index() ? { ...b, ...patch } : b));
  }

  move(from: number, to: number) {
    const list = [...this.blocks()];
    moveItemInArray(list, from, to);
    this.active.set(to);
    this.commit(list);
  }

  remove() {
    const list = [...this.blocks()];
    list.splice(this.index(), 1);
    this.commit(list);
  }

  cue(i: number, change?: Partial<Cue>) {
    const cues = [...this.selected().cues ?? []];
    if (change) cues[i] = { ...cues[i], ...change };
    else cues.splice(i, 1);
    this.edit({ cues });
  }
}
