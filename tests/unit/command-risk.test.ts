import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "../../src/shared/command-risk.js";

describe("classifyCommandRisk", () => {
  it("allows safe read-only inspection commands as read", () => {
    expect(classifyCommandRisk("hyprctl -j clients").risk).toBe("read");
    expect(classifyCommandRisk("hyprctl activewindow").risk).toBe("read");
    expect(classifyCommandRisk("playerctl status").risk).toBe("read");
    expect(classifyCommandRisk("ps -ef | grep codex").risk).toBe("read");
    expect(classifyCommandRisk("ls -la /tmp").risk).toBe("read");
    expect(classifyCommandRisk("git status --short && git log -n 5 --oneline").risk).toBe("read");
    expect(classifyCommandRisk("wpctl status").risk).toBe("read");
  });

  it("allows safe reversible desktop controls as low risk", () => {
    expect(classifyCommandRisk("playerctl play-pause").risk).toBe("low");
    expect(classifyCommandRisk("hyprctl dispatch focuswindow address:0x123").risk).toBe("low");
    expect(classifyCommandRisk("hyprctl dispatch workspace 4").risk).toBe("low");
    expect(classifyCommandRisk("wpctl set-volume @DEFAULT_AUDIO_SINK@ 50%").risk).toBe("low");
  });

  it("fails closed to high risk for destructive, privileged, package, or shell-escaping commands", () => {
    expect(classifyCommandRisk("rm -rf /tmp/foo").risk).toBe("high");
    expect(classifyCommandRisk("sudo ls").risk).toBe("high");
    expect(classifyCommandRisk("pacman -S htop").risk).toBe("high");
    expect(classifyCommandRisk("hyprctl dispatch exec ghostty").risk).toBe("high");
    expect(classifyCommandRisk("git push --force").risk).toBe("high");
    expect(classifyCommandRisk("echo hi > out.txt").risk).toBe("high");
    expect(classifyCommandRisk("echo $(whoami)").risk).toBe("high");
    expect(classifyCommandRisk("bash -c 'ls'").risk).toBe("high");
    expect(classifyCommandRisk("python3 -c 'print(1)'").risk).toBe("high");
    expect(classifyCommandRisk("env FOO=1 ls").risk).toBe("high");
    expect(classifyCommandRisk("find . -exec rm {} +").risk).toBe("high");
    expect(classifyCommandRisk("sed -i 's/a/b/' file.txt").risk).toBe("high");
    expect(classifyCommandRisk("unknown-binary --flag").risk).toBe("high");
  });

  it("blocks Protected Paths and Strict Offline network commands", () => {
    const ssh = classifyCommandRisk("cat ~/.ssh/id_ed25519", { protectedPaths: ["~/.ssh"] });
    expect(ssh.risk).toBe("high");
    expect(ssh.blocked).toBe("protected-path");

    const offline = classifyCommandRisk("curl https://example.com", { strictOffline: true });
    expect(offline.risk).toBe("high");
    expect(offline.blocked).toBe("offline");
  });
});
