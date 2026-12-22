import { Injectable } from '@nestjs/common';

/** Whether the process has been told to stop: it takes nothing new and ends what it has begun. */
@Injectable()
export class ShutdownState {
  private begun = false;
  private readonly listeners: (() => void)[] = [];

  get draining(): boolean {
    return this.begun;
  }

  /** Called once, by `runProcess`, before anything else of the stop. */
  begin(): void {
    if (this.begun) return;
    this.begun = true;
    for (const listener of this.listeners) listener();
  }

  onBegin(listener: () => void): void {
    this.listeners.push(listener);
  }
}
