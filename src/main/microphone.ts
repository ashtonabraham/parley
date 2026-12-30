/** What asking for the microphone needs from the Mac. The tests pass a pretend one. */
export interface MicrophoneAccess {
  status(): string;
  /** Brings up Apple's window, but only if it has never been answered. */
  ask(): Promise<boolean>;
  /** Makes macOS forget its answer for Parley, and only for Parley. */
  forget(): Promise<unknown>;
  openSettings(): Promise<unknown>;
}

/**
 * macOS asks once and then remembers. Someone who said no and now clicks the
 * microphone has changed their mind, so have it ask again: the answer is still
 * theirs to give. If it can't ask, because someone else manages this Mac or
 * Parley was started as part of another app, take them to the right page.
 */
export async function allowMicrophone(mac: MicrophoneAccess): Promise<boolean> {
  if (mac.status() === 'denied') await mac.forget();
  if (mac.status() === 'denied' || mac.status() === 'restricted') {
    await mac.openSettings();
    throw new Error('macOS didn’t let Parley ask for the microphone. You can turn it on in the settings that just opened.');
  }
  return mac.ask();
}
