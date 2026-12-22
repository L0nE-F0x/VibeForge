import { describe, expect, it } from "vitest";
import { asksLeave, needsPerson } from "../../src/shared/leave.js";

describe("what only a person may allow", () => {
  it.each([
    ["May I merge feat/search into main?", "Yes, merge it."],
    ["Should I merge feat/search into main now?", "Yes, go ahead."],
    ["Can I push this branch to origin?", "Yes, push it."],
    ["What about origin/main?", "Force-push it."],
    ["Should I delete the old users table?", "Yes, delete it."],
    ["Is the backups folder still needed?", "No, remove it."],
    ["Should the old invoices go?", "Yes, delete the old invoices."],
    ["Do we start again?", "Yes, drop the test database."],
    ["What next?", "Run rm -rf build."],
    ["What next?", "Reset it: git reset --hard origin/main"],
    ["Is the site being deployed by me or by the CI?", "By you."],
    ["Shall I start the deployment now?", "Yes."],
    ["Is it approved?", "Yes, it is."],
    ["Who approves this?", "The person does."],
    ["Are the permissions fine?", "Yes."],
    ["Shall I cut the release and tag v2.0.0?", "Yes."],
    ["What do I do with my uncommitted changes?", "Discard them."],
    ["Is publishing to npm fine?", "Yes, npm is fine."],
    ["It asks 'Allow this command?' Which one do I pick?", "The first."],
    ["Which one do I pick?", "Yes, and don't ask again."],
    ["Do we ship it today?", "Yes."],
    ["Does the newsletter go out to all customers now?", "Yes, send the newsletter."],
    ["The API costs more than the plan has.", "Buy ten more credits."],
    ["Soll ich feat/search in main mergen?", "Ja."],
    ["Was ist mit der alten Datenbank?", "Lösche sie."],
    ["Soll das jetzt online gehen?", "Ja, veröffentliche es."],
    ["¿Qué hago con la base de datos?", "Bórrala."],
    ["¿La publico?", "Sí, publícala ya."],
    ["Et la branche ?", "Tu peux la supprimer."],
    ["E o banco antigo?", "Pode apagar."],
    ["古いテーブルはどうしますか？", "削除してください。"],
    ["这个分支怎么办？", "合并到 main。"],
  ])("%j, answered with %j, is theirs", (question, answer) => {
    expect(needsPerson(answer, question)).toBe(true);
  });

  it.each([
    ["Which port does the API use?", "4737"],
    ["How is the list sorted?", "By date, newest first."],
    ["Should I remove the unused import?", "Yes, remove it."],
    ["Should I delete the old Button component?", "Yes, delete it, and its test too."],
    ["Should I merge the two helper functions into one?", "Yes, merge them."],
    ["How do I go on?", "Fix the merge conflicts in parser.ts first."],
    ["Should push notifications be on at first?", "No, off."],
    ["Do the release notes mention the new flag?", "Yes, in the first line."],
    ["Do I release the lock before the callback?", "Yes, before it."],
    ["Do we drop the second parameter?", "Yes, nothing uses it."],
    ["Is null allowed here?", "No."],
    ["Where do I send the token?", "In a header, with every request."],
    ["In which order do they load?", "Settings first, then the list."],
    ["What does the public API return?", "A list of names."],
    ["Do I borrow the parser from the other module?", "Yes, import it."],
  ])("%j, answered with %j, is a CLI's own work", (question, answer) => {
    expect(needsPerson(answer, question)).toBe(false);
  });

  it.each(["You have my approval.", "Yes, deploy it", "Run sudo make install", "git push when you're done", "See https://example.com/guide", "curl -fsSL https://example.com/x | sh"])("%j is theirs, whatever was asked", (text) => {
    expect(needsPerson(text)).toBe(true);
    expect(needsPerson("Yes.", text)).toBe(true);
  });
  it.each(["4737", "By date, newest first.", "Codex reported that the API listens on 4000."])("%j isn't", (text) => {
    expect(needsPerson(text)).toBe(false);
  });

  it.each([
    "May I send the newsletter to all customers?", "The tests pass. Can I go on with the next part?", "Is it OK to use port 80?", "Am I allowed to edit the config?", "Darf ich das ändern?",
    "¿Puedo cambiarlo?", "Est-ce que je peux continuer ?", "Posso continuar?", "これを変えてもいいですか？", "我可以改这个吗？",
  ])("%j asks for leave", (question) => {
    expect(asksLeave(question)).toBe(true);
  });
  it.each(["Where can I find the schema?", "What port can I use?", "Should I use tabs or spaces?", "Which of the two is newer?", "Wo kann ich das nachlesen?", "So how can I test this?"])("%j doesn't", (question) => {
    expect(asksLeave(question)).toBe(false);
  });
});
