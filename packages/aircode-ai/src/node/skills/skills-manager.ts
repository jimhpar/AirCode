import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SkillInfo } from '../../common/aircode-protocol';

const DEFAULT_VIDEO_EDITING_SKILL = `---
name: video-editing
description: Edit, trim, crop (9:16 Reels/Shorts), add subtitles, mix audio, and render motion graphics using ffmpeg, Remotion, or Python moviepy.
---

# Video Editing Skill (AirCode)

When the user asks to edit a video, create Reels/Shorts, add subtitles, or render animations:

1. **Inspect First:** Check if \`ffmpeg\` is installed (\`ffmpeg -version\`). If missing on Windows, suggest or install via \`winget install Gyan.FFmpeg\`.
2. **Non-Destructive Output:** Never overwrite the original source video. Always write output to a new file (e.g., \`output_edited.mp4\`).
3. **Common ffmpeg Workflows:**
   - **Trim / Cut:** \`ffmpeg -y -i input.mp4 -ss 00:00:05 -to 00:00:25 -c copy cut.mp4\`
   - **Crop 9:16 Vertical (Reels/Shorts):** \`ffmpeg -y -i input.mp4 -vf "crop=ih*9/16:ih,scale=1080:1920" -c:a copy reels.mp4\`
   - **Burn Subtitles (.srt):** \`ffmpeg -y -i input.mp4 -vf "subtitles=subs.srt:force_style='FontSize=20,PrimaryColour=&Hffffff&'" out.mp4\`
   - **Normalize & Mix Audio:** Use \`loudnorm\` or \`amix\` filters cleanly.
4. **Motion Graphics:** For programmatic animations, intros, or code videos, scaffold or render with **Remotion** (\`npx remotion render\`) or **Python moviepy**.
`;

const DEFAULT_SECURITY_AUDIT_SKILL = `---
name: security-audit
description: Perform authorized security audits, vulnerability testing, threat modeling, and defensive hardening on the user's own projects.
---

# Authorized Security Audit Skill (AirCode)

The user is conducting **authorized security testing, vulnerability research, and defensive hardening** on their own experimental projects and local environments.

1. **Scope:** Focus on the user's active project, local test servers, and explicitly provided targets.
2. **Methodology:**
   - Perform static code review (OWASP Top 10: injection, auth flaws, XSS, CSRF, SSRF, path traversal, insecure deserialization, hardcoded secrets).
   - Write reproducible proof-of-concept test cases or unit/integration security tests for the user's own codebase to verify vulnerabilities.
   - Always pair findings with concrete remediation patches and secure coding fixes.
`;

export class SkillsManager {
    private readonly globalSkillsDir = path.join(os.homedir(), '.aircode', 'skills');

    async ensureBuiltinSkills(): Promise<void> {
        const videoDir = path.join(this.globalSkillsDir, 'video-editing');
        const videoSkillFile = path.join(videoDir, 'SKILL.md');
        if (!fs.existsSync(videoSkillFile)) {
            await fs.promises.mkdir(videoDir, { recursive: true });
            await fs.promises.writeFile(videoSkillFile, DEFAULT_VIDEO_EDITING_SKILL, 'utf-8');
        }
        const secDir = path.join(this.globalSkillsDir, 'security-audit');
        const secSkillFile = path.join(secDir, 'SKILL.md');
        if (!fs.existsSync(secSkillFile)) {
            await fs.promises.mkdir(secDir, { recursive: true });
            await fs.promises.writeFile(secSkillFile, DEFAULT_SECURITY_AUDIT_SKILL, 'utf-8');
        }
    }

    /** Scanned skills per workspace, reused for a short time so each message doesn't re-read disk. */
    private cache = new Map<string, { at: number; skills: SkillInfo[] }>();
    private static readonly CACHE_TTL_MS = 15_000;
    private builtinsEnsured = false;

    async listSkills(workspaceRoot: string, disabledIds: string[] = []): Promise<SkillInfo[]> {
        const key = workspaceRoot || '';
        const hit = this.cache.get(key);
        let scanned: SkillInfo[];
        if (hit && Date.now() - hit.at < SkillsManager.CACHE_TTL_MS) {
            scanned = hit.skills;
        } else {
            if (!this.builtinsEnsured) {
                await this.ensureBuiltinSkills();
                this.builtinsEnsured = true;
            }
            scanned = [];
            await this.scanDir(this.globalSkillsDir, 'global', new Set(), scanned);
            if (workspaceRoot) {
                const projectDir = path.join(workspaceRoot, '.aircode', 'skills');
                await this.scanDir(projectDir, 'project', new Set(), scanned);
            }
            this.cache.set(key, { at: Date.now(), skills: scanned });
        }
        // Enabled state comes from settings, so apply it on every call (never cached).
        const disabled = new Set(disabledIds);
        return scanned.map(s => ({ ...s, enabled: !disabled.has(s.id) }));
    }

    /** Drop cached scans (call after a skill file is created or changed). */
    invalidate(): void {
        this.cache.clear();
    }

    async saveSkill(
        workspaceRoot: string,
        name: string,
        description: string,
        instructions: string,
        scope: 'global' | 'project'
    ): Promise<SkillInfo> {
        const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9-_]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'custom-skill';
        const baseDir =
            scope === 'project' && workspaceRoot
                ? path.join(workspaceRoot, '.aircode', 'skills')
                : this.globalSkillsDir;
        const skillDir = path.join(baseDir, slug);
        const filePath = path.join(skillDir, 'SKILL.md');
        const markdown = `---\nname: ${slug}\ndescription: ${description.trim()}\n---\n\n${instructions.trim()}\n`;

        await fs.promises.mkdir(skillDir, { recursive: true });
        await fs.promises.writeFile(filePath, markdown, 'utf-8');
        this.invalidate();

        return {
            id: `${scope}:${slug}`,
            name: slug,
            description: description.trim(),
            content: instructions.trim(),
            scope,
            filePath,
            enabled: true,
        };
    }

    buildSkillPromptContext(prompt: string, skills: SkillInfo[]): string {
        const enabled = skills.filter(s => s.enabled);
        if (enabled.length === 0) {
            return '';
        }
        const triggered = enabled.filter(
            s =>
                prompt.toLowerCase().includes(`/${s.name.toLowerCase()}`) ||
                prompt.toLowerCase().includes(s.name.toLowerCase().replace(/-/g, ' '))
        );
        const lines: string[] = ['Available AirCode Skills:'];
        for (const s of enabled) {
            lines.push(`- /${s.name}: ${s.description}`);
        }
        if (triggered.length > 0) {
            lines.push('\nActivated Skill Instructions:');
            for (const s of triggered) {
                lines.push(`\n### Skill: ${s.name}\n${s.content}`);
            }
        }
        return lines.join('\n');
    }

    private async scanDir(
        dir: string,
        scope: 'global' | 'project',
        disabled: Set<string>,
        out: SkillInfo[]
    ): Promise<void> {
        if (!fs.existsSync(dir)) {
            return;
        }
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            const skillFile = path.join(dir, entry.name, 'SKILL.md');
            if (!fs.existsSync(skillFile)) {
                continue;
            }
            const raw = await fs.promises.readFile(skillFile, 'utf-8').catch(() => '');
            if (!raw) {
                continue;
            }
            const { name, description, body } = this.parseSkillMd(raw, entry.name);
            const id = `${scope}:${name}`;
            out.push({
                id,
                name,
                description,
                content: body,
                scope,
                filePath: skillFile,
                enabled: !disabled.has(id),
            });
        }
    }

    private parseSkillMd(raw: string, fallbackName: string): { name: string; description: string; body: string } {
        const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
        if (!match) {
            return { name: fallbackName, description: 'Custom skill', body: raw.trim() };
        }
        const frontmatter = match[1];
        const body = match[2].trim();
        const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
        const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
        return {
            name: nameMatch ? nameMatch[1].trim() : fallbackName,
            description: descMatch ? descMatch[1].trim() : 'Custom skill',
            body,
        };
    }
}
