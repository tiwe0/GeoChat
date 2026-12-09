import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGithub, parseMirror } from "../website/src/lib/release";
import { r2ManifestFilename, RELEASE_CHECK_COMMANDS } from "../scripts/release.mjs";

const root = join(import.meta.dir, "..");

describe("release publication boundaries", () => {
  test("clean-runner resources precede Rust compilation and immutable tags can be rebuilt", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/tauri-package.yml"), "utf8")) as {
      on: { workflow_dispatch: { inputs: { release_tag: unknown } } };
      jobs: Record<string, { steps: Array<{ name: string; run?: string; uses?: string; with?: { ref?: string; components?: string } }>; if?: string }>;
    };
    const verify = workflow.jobs.verify.steps;
    expect(verify.find((step) => step.name === "Install Linux system dependencies")?.run).toContain("ripgrep");
    for (const name of ["verify", "package"]) {
      const rust = workflow.jobs[name].steps.find((step) => step.name === "Set up Rust");
      expect(rust?.uses).toBe("dtolnay/rust-toolchain@3db9de313aa3e84732d075f6fd8938cc0d6d4b58"); // 1.96.0 action
      if (name === "verify") expect(rust?.with?.components).toBe("rustfmt, clippy");
    }
    const prepareIndex = verify.findIndex((step) => step.run === "bun run tauri:prepare");
    const clippyIndex = verify.findIndex((step) => step.run?.startsWith("cargo clippy"));
    expect(prepareIndex).toBeGreaterThanOrEqual(0);
    expect(clippyIndex).toBeGreaterThanOrEqual(0);
    expect(prepareIndex).toBeLessThan(clippyIndex);
    expect(workflow.on.workflow_dispatch.inputs.release_tag).toBeDefined();
    for (const name of ["verify", "package", "release", "mirror"]) {
      const checkout = workflow.jobs[name].steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout?.with?.ref).toBe("${{ inputs.release_tag && format('refs/tags/{0}', inputs.release_tag) || github.ref }}");
    }
    expect(workflow.jobs.release.if).toContain("startsWith(inputs.release_tag, 'v')");
    expect(workflow.jobs.mirror.if).toContain("startsWith(inputs.release_tag, 'v')");
    expect(workflow.jobs.release.if).toContain("github.event_name == 'push'");
    expect(workflow.jobs.mirror.if).toContain("github.event_name == 'push'");
  });

  test("stable parsers accept stable releases and reject preview payloads", () => {
    const mirror = {
      tag: "v0.7.0", version: "0.7.0", prerelease: false,
      assets: [{ name: "GeoChat.dmg", url: "https://example.test/GeoChat.dmg", size: 42 }]
    };
    expect(parseMirror(mirror)?.version).toBe("0.7.0");
    expect(parseMirror({ ...mirror, tag: "v0.7.0-preview", version: "0.7.0-preview", prerelease: true })).toBeNull();
    const github = {
      tag_name: "v0.7.0", prerelease: false, draft: false,
      assets: [{ name: "GeoChat.dmg", browser_download_url: "https://example.test/GeoChat.dmg", size: 42 }]
    };
    expect(parseGithub(github)?.version).toBe("0.7.0");
    expect(parseGithub({ ...github, tag_name: "v0.7.0-preview", prerelease: true })).toBeNull();
    expect(parseGithub({ ...github, draft: true })).toBeNull();
  });

  test("tag workflow marks prereleases and keeps preview manifests out of stable latest", () => {
    const workflow = readFileSync(join(root, ".github/workflows/tauri-package.yml"), "utf8");
    expect(workflow).toContain('release_flags=(--prerelease --latest=false)');
    expect(workflow).not.toContain('--latest=true');
    expect(workflow).toContain('"${release_flags[@]}"');
    expect(workflow).toContain("manifest=preview.json");
    expect(workflow).toContain("manifest=latest.json");
    expect(workflow).toContain('release-assets/$MANIFEST_NAME');
    expect(workflow).toContain('$BUCKET/$PREFIX/$MANIFEST_NAME');
    expect(workflow).toContain('sha256="$(sha256sum "$file" | awk \'{print $1}\')"');
    expect(workflow).toContain('$BUCKET/$PREFIX/$TAG_NAME/$sha256/$name');
  });

  test("website requests and caches the stable channel without preview fallbacks", () => {
    const site = readFileSync(join(root, "website/src/site.ts"), "utf8");
    const feed = readFileSync(join(root, "website/src/lib/release.ts"), "utf8");
    const page = readFileSync(join(root, "website/src/pages/Download.tsx"), "utf8");
    expect(site).toContain("PREVIEW_RELEASE_TAG: string | null = null");
    expect(site).toContain('`tags/${PREVIEW_RELEASE_TAG}`');
    expect(site).toContain('PREVIEW_RELEASE_TAG ? "preview.json" : "latest.json"');
    expect(site).toContain('PREVIEW_RELEASE_TAG ? `tags/${PREVIEW_RELEASE_TAG}` : "latest"');
    expect(feed).toContain('`geochat:release:${PREVIEW_RELEASE_TAG ?? "stable"}`');
    expect(feed).toContain('body.tag !== PREVIEW_RELEASE_TAG');
    expect(feed).toContain('tag !== PREVIEW_RELEASE_TAG');
    expect(feed).toContain('body.prerelease === true || version.includes("-")');
    expect(feed).toContain('body.prerelease === true || tag.includes("-")');
    expect(feed).toContain('`${DOWNLOADS_BASE}/${DOWNLOAD_MANIFEST}`');
    expect(page).toContain('t.download.preview');
    expect(page).toContain('href={FEATURED_RELEASE_URL}');
  });

  test("installer manifest preserves preview tag paths and integrity metadata", () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-preview-manifest-"));
    try {
      writeFileSync(join(directory, "GeoChat_0.7.0.dmg"), "fixture installer");
      const output = join(directory, "preview.json");
      const result = Bun.spawnSync(["node", join(root, "scripts/build-r2-download-manifest.mjs"),
        "--assets", directory, "--tag", "v0.7.0-preview", "--base", "https://example.test/geochat", "--out", output]);
      expect(result.exitCode).toBe(0);
      const manifest = JSON.parse(readFileSync(output, "utf8"));
      expect(manifest.tag).toBe("v0.7.0-preview");
      expect(manifest.version).toBe("0.7.0-preview");
      expect(manifest.prerelease).toBe(true);
      expect(manifest.assets[0].sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.assets[0].url).toBe(
        `https://example.test/geochat/v0.7.0-preview/${manifest.assets[0].sha256}/GeoChat_0.7.0.dmg`
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("hardens release workflow dependencies, target-platform tests, wrangler pinning, and release.mjs checks", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/tauri-package.yml"), "utf8")) as {
      jobs: {
        package: { steps: Array<{ name: string; run?: string }> };
        release: { needs: string[] | string };
        mirror: { steps: Array<{ name: string; run?: string }> };
      };
    };
    const websiteWorkflow = readFileSync(join(root, ".github/workflows/website.yml"), "utf8");

    expect(workflow.jobs.release.needs).toEqual(["package", "verify-plugin"]);
    const targetTestStep = workflow.jobs.package.steps.find((step) => step.run?.startsWith("cargo test "));
    expect(targetTestStep?.run).toBe("cargo test --manifest-path src-tauri/Cargo.toml");

    const mirrorUpload = workflow.jobs.mirror.steps.find((step) => step.name === "Upload installers and manifest to R2")?.run ?? "";
    expect(mirrorUpload).toContain("wrangler@4.171.1");
    expect(mirrorUpload).not.toMatch(/wrangler@4(?:\s|$)/);

    expect(websiteWorkflow).toContain("wrangler@4.171.1");
    expect(websiteWorkflow).toContain("wranglerVersion: '4.171.1'");
    expect(websiteWorkflow).not.toContain("wrangler@3.");

    expect(r2ManifestFilename("v0.8.0-rc.1")).toBe("preview.json");
    expect(r2ManifestFilename("v0.8.0-preview")).toBe("preview.json");
    expect(r2ManifestFilename("v0.8.0")).toBe("latest.json");

    const serializedChecks = RELEASE_CHECK_COMMANDS.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
    expect(serializedChecks).toContain("bun run quality:check");
    expect(serializedChecks).toContain("cargo fmt --manifest-path src-tauri/Cargo.toml --check");
    expect(serializedChecks).toContain("bun run tauri:prepare");
    expect(serializedChecks).toContain("cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings");
    expect(serializedChecks).toContain("cargo test --manifest-path src-tauri/Cargo.toml");
    expect(serializedChecks).toContain("bun test ./tests");
    expect(serializedChecks.indexOf("bun run tauri:prepare")).toBeLessThan(
      serializedChecks.indexOf("cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings")
    );
  });

  test("rebuilding the same tag with different bytes produces a different immutable URL", () => {
    const directory = mkdtempSync(join(tmpdir(), "geochat-rebuilt-manifest-"));
    try {
      const installer = join(directory, "GeoChat_0.7.0.dmg");
      const output = join(directory, "latest.json");
      const buildManifest = () => {
        const result = Bun.spawnSync([
          "node", join(root, "scripts/build-r2-download-manifest.mjs"),
          "--assets", directory, "--tag", "v0.7.0", "--base", "https://example.test/geochat", "--out", output
        ]);
        expect(result.exitCode).toBe(0);
        return JSON.parse(readFileSync(output, "utf8"));
      };

      writeFileSync(installer, "first v0.7.0 installer bytes");
      const first = buildManifest();
      writeFileSync(installer, "replacement v0.7.0 installer bytes");
      const replacement = buildManifest();

      expect(first.tag).toBe("v0.7.0");
      expect(replacement.tag).toBe("v0.7.0");
      expect(first.assets[0].name).toBe(replacement.assets[0].name);
      expect(first.assets[0].sha256).not.toBe(replacement.assets[0].sha256);
      expect(first.assets[0].url).not.toBe(replacement.assets[0].url);
      expect(first.assets[0].url).toContain(`/${first.assets[0].sha256}/`);
      expect(replacement.assets[0].url).toContain(`/${replacement.assets[0].sha256}/`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
