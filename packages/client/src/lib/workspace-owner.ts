/**
 * Whose data this browser keeps: the answers kept for when there is no
 * connection (`#lib/offline.ts`) and the local store of `sync`. Both belong to
 * one person, however their session ended and however the next one signs in.
 */
import { forgetWorkspace } from '#lib/offline.js';
import { releaseUnit } from '#lib/tenant.js';
import { sync } from '#lib/zveltio.js';

const KEY = 'zveltio.workspaceOwner';

/**
 * Take the browser over for `userId`: unless it is already theirs, delete what it
 * keeps. Answers whether it did. The name outlives a sign-out, so an answer kept
 * while signing out is deleted too when someone else comes.
 */
export async function ownWorkspace(userId: string): Promise<boolean> {
  try {
    if (localStorage.getItem(KEY) === userId) return false;
  } catch {
    // Storage refused by the browser: nobody is known to have been here.
  }
  await forgetWorkspace();
  try {
    await sync.clearLocalData();
    releaseUnit();
    // Last: what could not be deleted is tried again the next time.
    localStorage.setItem(KEY, userId);
  } catch {
    // The browser refuses storage; the workspace works without it.
  }
  return true;
}
