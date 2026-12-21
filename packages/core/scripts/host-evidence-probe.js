#!/usr/bin/env node

import { probeHostEvidence } from "../src/host-evidence-probe.js"

const report = await probeHostEvidence()
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
