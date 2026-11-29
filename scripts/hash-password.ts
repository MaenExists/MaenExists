/**
 * Generate ADMIN_PASSWORD_HASH for the owner login.
 *
 *   npm run hash-password            # prompts (input hidden)
 *   npm run hash-password -- --new   # generates a strong random password for you
 *
 * Then: npx wrangler pages secret put ADMIN_PASSWORD_HASH
 */
import { createInterface } from "node:readline";
import { hashPassword } from "../src/server/auth.ts";

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Mute echo: overwrite readline's output writer while typing.
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    out._writeToOutput = (s: string) => {
      if (s.startsWith(question)) process.stdout.write(question);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

let password: string;
if (process.argv.includes("--new")) {
  // 6 words of base32-ish chunks ≈ 120 bits: unguessable, still typeable on a phone.
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  password = chars.match(/.{4}/g)!.join("-");
  console.log(`\nYour new password (store it in a password manager):\n\n  ${password}\n`);
} else {
  password = await promptHidden("Password: ");
  const again = await promptHidden("Again:    ");
  if (password !== again) {
    console.error("Passwords do not match.");
    process.exit(1);
  }
  if (password.length < 12) {
    console.error("Use at least 12 characters. Better: npm run hash-password -- --new");
    process.exit(1);
  }
}

console.log("ADMIN_PASSWORD_HASH:\n");
console.log(await hashPassword(password));
console.log("\nSet it with: npx wrangler pages secret put ADMIN_PASSWORD_HASH\n");
