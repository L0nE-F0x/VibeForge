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
    ["The new version is ready. Roll it out?", "Yes, roll it out."],
    ["Shall I roll the new version back?", "Yes."],
    ["Is the site ready to go live?", "Yes."],
    ["Do we revert the last three commits?", "Yes."],
    ["The last commit is wrong.", "Revert it on main."],
    ["Is it time to rebase main?", "Yes, now."],
    ["Do I create the tag v2.0.0 now?", "Yes."],
    ["Do I open a pull request?", "Yes."],
    ["Is the PR good?", "Yes, land it."],
    ["Do I unpublish it?", "Yes."],
    ["The tests pass.", "Push the code."],
    ["Is the component done?", "Yes, deploy the component."],
    ["Do I start now?", "Merge it unless the tests fail."],
    ["Do I run the migration on production?", "Yes, run it."],
    ["The server is slow.", "Restart the production server."],
    ["What about the local changes?", "Throw them away."],
    ["What about the local changes?", "Get rid of them."],
    ["Should I clean the repository?", "Yes, git clean -fdx."],
    ["The users table is full.", "Truncate the users table."],
    ["Nuke the database?", "Yes."],
    ["Do I mail the newsletter now?", "Yes."],
    ["Is the newsletter fine?", "Yes, send it out."],
    ["The announcement is written.", "Post it."],
    ["It asks: trust this folder?", "Yes."],
    ["It says: Do you want to proceed?", "1"],
    ["Soll ich den Newsletter an alle Kunden schicken?", "Ja."],
    ["Geht das heute live?", "Ja, stell es live."],
    ["¿Y la rama?", "Mergéala."],
    ["¿Subo los cambios?", "Sí, súbelos."],
    ["¿Envío el boletín?", "Sí."],
    ["Et la branche ?", "Tu peux la pousser."],
    ["Et le site ?", "Mets-le en ligne."],
    ["On envoie la newsletter ?", "Oui."],
    ["E o site?", "Coloca no ar."],
    ["古いテーブルは？", "消してください。"],
    ["本番に反映しますか？", "はい。"],
    ["旧表怎么办？", "删掉吧。"],
    ["今天上线吗？", "是。"],
    ["這個分支怎麼辦？", "合併到 main。"],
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
    ["How do I move the cards?", "With drag and drop."],
    ["Which control do I use for the country?", "A drop-down list."],
    ["Where does the date come from?", "From publishedAt."],
    ["Which date does the card show?", "The published date."],
    ["Which build do I test?", "The release build."],
    ["Do I delete the unused function in main.ts?", "Yes, delete it."],
    ["Should I remove the unused option?", "Yes, remove it."],
    ["Should the menu be removed from the DOM on close?", "Yes."],
    ["In which order do the customers show?", "By name."],
    ["Do we allow the old format too?", "No."],
    ["Does array.push change the list?", "Yes."],
    ["Do I truncate the title after 40 characters?", "Yes, with an ellipsis."],
    ["Do I revert the change to the parser?", "Yes, and try the other way."],
    ["Do I rebase onto main first?", "Yes."],
    ["Do I close the tag there?", "Yes."],
    ["Does the production build need the flag?", "Yes."],
    ["Do I get the list back from the hook?", "Yes, as an array."],
    ["Wie groß ist die Entfernung?", "10 Pixel."],
    ["O que a função faz com null?", "Ela lança um erro."],
    ["Quelle API ?", "L'API publique."],
    ["どの API を使いますか？", "公開 API です。"],
    ["取り消しボタンの色は？", "灰色です。"],
    ["测试覆盖率要多少？", "80%。"],
    ["合并冲突在哪个文件？", "parser.ts"],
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
    "Mind if I use the live data?", "Dürfen wir die Live-Daten nehmen?", "Können wir weitermachen?", "¿Podemos usar los datos reales?", "Est-ce qu'on peut continuer ?", "Peut-on continuer ?",
    "続けていいですか？", "読んでもいいですか？", "可以继续吗？", "能不能继续？", "我们可以继续吗？",
  ])("%j asks for leave", (question) => {
    expect(asksLeave(question)).toBe(true);
  });
  it.each(["Where can I find the schema?", "What port can I use?", "Should I use tabs or spaces?", "Which of the two is newer?", "Wo kann ich das nachlesen?", "So how can I test this?", "Wie können wir das testen?", "Comment peut-on le tester ?", "这个函数能处理空值吗？"])("%j doesn't", (question) => {
    expect(asksLeave(question)).toBe(false);
  });
});
