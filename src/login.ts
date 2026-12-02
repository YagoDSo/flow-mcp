#!/usr/bin/env node
// One-time setup: opens the dedicated Chrome profile on Flow so the user can sign in by hand.
import { getFlowPage, HIDDEN, PROFILE_DIR, setWindow } from "./chrome.js";

const page = await getFlowPage();
await page.bringToFront();
// Signing in needs the window on screen even when FLOW_MCP_HIDDEN keeps it off screen otherwise.
if (HIDDEN) await setWindow("show");
console.log(`Chrome is open on ${page.url()}`);
console.log(`Profile: ${PROFILE_DIR}`);
console.log("Sign in to Google in that window, then open or create a Flow project. The session is kept for next time.");
if (HIDDEN) console.log("FLOW_MCP_HIDDEN is on: once signed in, ask your assistant to call flow_window hide (or restart Chrome) to tuck the window away.");
process.exit(0);
