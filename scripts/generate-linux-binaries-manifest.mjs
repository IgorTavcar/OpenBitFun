#!/usr/bin/env node
import { writeCliManifest } from './generate-cli-binaries-manifest.mjs';

writeCliManifest({ linux: true });
