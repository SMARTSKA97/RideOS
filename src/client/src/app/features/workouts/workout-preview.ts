import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { schedule, type Workout } from '@workout/ride';

@Component({
  selector: 'ride-workout-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true' },
  template: `
    <svg viewBox="0 0 100 42" preserveAspectRatio="none" class="block h-full w-full">
      @for (step of shape(); track $index) {
        <polygon [attr.points]="step.points" [attr.fill]="step.color" stroke="var(--color-panel)" stroke-width=".5"/>
      }
    </svg>`
})
export class WorkoutPreview {
  readonly workout = input.required<Workout>();
  readonly ftp = input.required<number>();
  readonly shape = computed(() => {
    const {blocks, duration} = schedule(this.workout());
    const peak = blocks.reduce((max,b) => Math.max(max, b.target, b.endTarget ?? 0), this.ftp());
    let x = 0;
    const y = (w: number) => 39 - 36 * w / Math.max(1, peak);
    return blocks.map(b => {
      const left = x;
      x += 100 * b.seconds / Math.max(1, duration);
      const end = b.endTarget ?? b.target;
      const fraction = Math.max(end,b.target) / this.ftp();
      const color = fraction > 1.05 ? '#ff9a70' : fraction > .75 ? 'var(--accent)' : '#65c8de';
      return {points: left+',42 '+left+','+y(b.target)+' '+x+','+y(end)+' '+x+',42', color};
    });
  });
}
