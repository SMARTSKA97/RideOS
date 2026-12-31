import { Injectable, signal } from '@angular/core';
import type { Activity } from '@workout/activity';
import type { Workout } from '@workout/ride';

export type AppPage = 'connect' | 'home' | 'workouts' | 'create' | 'history' | 'ride' | 'ride-detail';

export interface ActiveWorkoutMeta {
  title: string;
  category?: string;
  workout: Workout;
  isFreeRide?: boolean;
  targetPower?: number;
  targetCadence?: number;
}

@Injectable({ providedIn: 'root' })
export class Navigation {
  /** Initial page is Connect Devices; user can skip to Home anytime. */
  readonly page = signal<AppPage>('connect');
  readonly selectedRide = signal<Activity | null>(null);
  readonly pendingDraft = signal<{ title: string; workout: Workout } | null>(null);
  readonly activeMeta = signal<ActiveWorkoutMeta | null>(null);

  readonly routeImport = signal(false);

  go(target: AppPage, routeImport = false) {
    this.routeImport.set(target === 'create' && routeImport);
    this.page.set(target);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  openRideDetail(ride: Activity) {
    this.selectedRide.set(ride);
    this.go('ride-detail');
  }
}
