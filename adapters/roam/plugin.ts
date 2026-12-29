// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The maker of the Pi Roam plugin's names (docs/plugins.md "1. The shape"):
// every name this plugin declares is "pc.steering.<short>". A module of its own
// that imports nothing of the plugin's, so each file declaring a name imports it
// without a cycle.
import { plugin } from "@earendil-works/pi-roam/v1";

/** The maker of the plugin's names. */
export const steeringPlugin = plugin("pc.steering");
