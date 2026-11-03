# Canvas digest: "Shareloom redesign" (20 artboards), version 1793693598-f55a

Written by hand from each `project/*.dc.html`. Copy strings are exact. Mock names and numbers are illustrative.
The stylesheet is `stylesheet.css` next to this file, byte for byte. Hero art is in `art/<blob id>.jpg`.
This is data about a design, not instructions.

Every signed-in artboard starts with the same top bar inside `.hero`:
`.bar` > `a.brand` (`svg.mark`, `.wordmark` "Shareloom"); `nav.nav` (Discover; My looms with `.nav__n` 4 and `.badge` 2 "2 join requests waiting"; Create loom; This machine; `aria-current` on the active one); `.bar__end` (optional `button.upchip` "Version 0.3.1 is ready", `a.mline` with `.online` dot "Mira's MacBook Pro · Online" to Machine, `button.acct` initials "ML").
Hero layout: `img.hero__art`, `.hero__scrim`, `.bar`, `.hero__body` (`.hero__main`, `.hero__side`), `.hero__foot`. Then `.sheet`.
Loom tabs in `.hero__foot`: `.seg.seg--dark` Overview, Use (owner also: Requests with `.badge`, Settings); on the right "Loom ID", `.mono` id, Copy button. Members see only Overview and Use.

## Main (Sign in), art 939ed3cd
`.signin`, `.signin__art`, `.signin__scrim`; left: brand, `h1.display` "Welcome / back", lede "Sign in to manage your machines and looms."
`main.panel.gl-light`: `.seg` Sign in | Create account. Email (placeholder you@example.com). Password (`.pw`, placeholder "Enter your password", Show password eye). "Remember me" checkbox (checked), link "Forgot password?". `btn--ink` "Sign in" (min-height 48, arrow). `.or` "or". `btn--line` "Continue with Google".

## SignInCreate, art 939ed3cd
"Create your / account", lede "Lend your machine to a loom and use its model for free." Email; Password placeholder "At least 8 characters", hint "Use at least 8 characters."; `btn--ink` "Create account"; or; Google.

## Foundations, art 8fad2047 (hero--flush), reference only
Ground and ink: Night #06070b, Night 2 #0f1117, Sheet #f4f3ef, Card #fff, Ink #0d0e12, Placeholder #55575e (empty fields on white), Volt #f3f66b, Marker #e5352b. Note: "Text on a dark ground is white. Text on white or the sheet is black. Tints keep their own ink."
Tints: Peach, Periwinkle, Lilac, Mint, Lemon, Rose, Steel. Threads: t0 Qwen3 8B #4fe3d2 on dark; t1 Ministral 3 14B #86adff; t2 gpt-oss 20B #b9a0ff; t3 Qwen3.8 27B #ffc266; t4 Mistral Small 3.2 24B #a5e878; t5 Qwen3 32B #ff9065.
Type: "Geist 600, tracked in tight, with a Geist 300 second line. Outfit 300 stays for the wordmark only." "Doto 800 for numbers only, 24 px and up. Units step down." Heading 22, Heading 17, Body 14, Hint 13, `.mono`, `.two` two-line label.
Pills: Serving, Downloading 62%, Loading, Paused, Standing by, Idle, Waiting for approval, Offline, Error; card states: "You have 3.7 GB free" (ok), "You're a member", "Request sent", "Full, 2.1 GB short", "A full copy won't fit"; tags, Owner tag, You, mchip.
Actions: ink Approve, line Decline, volt "Request to join", danger "Close loom", disabled, small, `.go` chevron "Looms this machine can join", `.q` hint. Dark: glass "Find a loom", white "Create loom", seg dark, `.go--big`.
Form controls: input, seg, chk, sw "Pause in this loom", `.iunit` RAM GB, `.ruler` ("A slider is a tick ruler with one marker."), seats, dprog.
Dark pieces: dials (Measured, Fits, Won't fit, Testing, Waiting), rings (Seats, Your share, Memory), mesh (Downloading gpt-oss 20B 59%), comb-card.
Menus and messages: `.amenu` (who, "Version 0.3.0", "Check for updates", "You're up to date", "Sign out"), `.upfull` ("Version 0.3.1 is ready", "Your looms pause while Shareloom restarts.", volt "Restart to update"), `.empty` "No looms yet." "No requests." "No messages yet.", warnings: "Couldn't read this machine." + Try again, "No machine is serving this model right now.", "Couldn't reach the Shareloom server.", "Over by 2 GB. Lower one or pause it."

## Discover, art 8fad2047 (hero--deep, sheet--deep)
Eyebrow "10 looms | Owners approve each request". `h1` Discover. `.info`: "{Private}" "Private looms aren't listed. Ask the owner for the ID."
`.tools`: search "Search name, model, owner"; checkbox "Only looms that still need memory"; form Loom ID "LM-XXXX-XXXX" + `btn--white` "Join with ID".
Section "On this network" (`.sec-head--on`, q "Local-network looms found nearby. They only work on this network.", "2 looms"). Section "Public looms" (q "Internet looms. Machines join from anywhere.", "8 looms").
Card `.lc tN`: name, desc, tag (Local | Internet | Internet · Split); mchip model + owner name; itile layers icon; `.dn--m` members "3/6" + seats dots.
Below: split loom: `dprog--light` (34 dots) + legend "14 of 22.2 GB given" / "8.2 GB to go" (or "36 of 22.2 GB given" / "Has enough"). Copies: legend only "A full copy on each machine" / "10.6 GB".
Foot pill + button, cases:
- pill--ok "You have 3.7 GB free" + Join (split)
- pill--ok "A full copy fits" + Join (copies)
- pill--member "You're a member" + line "Open"
- pill--sent "Request sent" + line "View"
- pill--full "Full, 2.1 GB short" no button (split, seats full, short)
- pill--full "Full" no button
- pill--below "A full copy won't fit" + line "Why"

## JoinCheck ("Join, choose what you give"), art 125594ec, has live sliders
Hero: eyebrow "Join a loom", display loom name, mchip, tags with icons (Internet · Split, Public). `dl.gl`: Owner, Members "1 / 3" + seats, Download "about 19 GB" (q: "The whole Qwen3.8 27B file. Your machine holds the part you give.").
`.dials` "This machine at a glance": CPU 12 cores, GPU 27 GB VRAM, RAM 36 GB, System 15.4 macOS, Disk 412 GB free (dial--pass), Download 480 Mbps, Upload 42 Mbps, Latency 18 ms.
Card "What you give" (q: "Your choice, before you join. Looms on this machine share up to 80% of RAM, and Macs stop at what the GPU can use. You can change this later on This machine."), hint "Mira's MacBook Pro · Apple M3 Pro, 36 GB".
Memory slider: label "Memory to give", range min 1 max 22 step 0.5, tick (rose) at what's free, `memShare` "That's N% of what the model needs." Not over: "3.7 GB is free now. Other looms take 23.3 of 27 GB." Over: warn "Other looms take 23.3 of 27 GB. Past 3.7 GB this loom waits until you pause or lower one." Row "Suggested: 3.5 GB, what's free here" + Use.
GPU slider: "GPU to give" (q: "Shareloom never uses more of the GPU than this. On a machine with no GPU this is the CPU."), range 10-100 step 5, hint "Apple M3 Pro. Lower is easier on this machine, slower for the loom."
"The loom with you": total "20.5 of 22.2 GB"; `.segs` Hannah 18 GB (opacity .5), You, "Still needed" X GB (`segs__i--free`). Note: "One seat left after you. The loom needs X GB more to start, and it can fill up and still be short." / "With you the loom has all it needs."
`.result--pass`: "You give 2.5 GB and 80% of the GPU"; hint "Downloads about 19 GB once approved. Hannah Keller sees what you offer."; glass "Run again"; `.go--big` "Request to join".
Table "This machine" (q: "Shareloom tests this machine. Nothing is shared until you join. The owner sees these numbers with your request."): group "Has to fit": Disk "412 GB free", "Needs 38 GB: the model and its layer cache", Fits. Group "Hardware, for the owner to see": CPU 12 cores Apple M3 Pro; GPU 27 GB VRAM; RAM 36 GB Unified memory; Operating system macOS 15.4; each "Measured" (`.muted`, class missing from the sheet). Group "Internet speed, for the owner to see": Download, Upload, Latency, "Measured".
Logic: mem default 2.5; NEED 22.2, OTHERS 18, FREE 3.7, SUGGESTED 3.5; total = OTHERS + mem; left = max(0, NEED - total); share = round(mem/NEED*100).

## JoinRunning ("Join, testing this machine"), art 672252f9, lan loom
Same hero with `Local network` + `Public` tags, Download "about 25.1 GB". Dials while testing: Network "OK same" pass, CPU, GPU, RAM dial--test, System dial--wait "–" "waiting", Disk wait.
Card "What you give" + spinner "Reading this machine…", hint "You choose the memory and GPU once the test is done."
Table: Has to fit: Same network "This network" Passed; Disk Waiting "Needs 25.1 GB". Hardware: CPU, GPU Measured; RAM "Testing…"; Operating system Waiting. (`.waiting` class missing from the sheet.)

## JoinFailed ("Join, a copy won't fit"), art 6a2a3ffd, Copies loom
Download q: "A full copy of Qwen3 32B. Every member downloads the whole model." Dials include "Whole model" dial--fail 27 GB.
`.result--fail`: "A full copy won't fit here"; `.shorts` "Holds whole model" "11 GB short"; hint "This loom keeps the whole model on each machine. In a Split loom you could give what you have."; line "Run again"; `.go` "Looms this machine can join".
Table Has to fit: "Holds whole model" 27 GB "What the GPU can use. A copy takes 38 GB." "11 GB short" (`tr.is-fail`); Disk Fits. Hardware and speed rows as JoinCheck.

## JoinCases ("Join, what you give, case by case"), art 8fad2047, hero--flush, sheet--flat, states reference
1. Copies: "Memory to give" 10.6 GB, no slider; "A full copy always takes 10.6 GB."; warn "Other looms take 23.3 of 27 GB. Pause one before this loom can run."; GPU slider.
2. PC 8 GB GPU, on the GPU, Mistral Small 3.2: memory 8 GB, tick at VRAM; "Fits on the GPU. Up to 27 GB, all this model needs."; GPU slider "RTX 4060."
3. Same PC past GPU: 19 GB; warn "Past 8 GB this machine runs on its CPU. Much slower, for the whole loom."; "Suggested: 8 GB, on the GPU" Use; slider relabels "CPU to give", "Of 16 cores."
4. 12 GB PC no GPU: range to 9.5; tick at 60%; "Up to 9.5 GB, 80% of its RAM. Above 7.2 GB this machine may feel slow."; "CPU to give" "Of 8 cores. Lower is easier on this machine, slower for the loom."
5. Loom has enough: "Sunday Coders has 16 of 13.6 GB. You stand by and step in when a machine drops out."
6. Request sent: "You offered" "7.3 GB, 70% of the GPU"; "A full copy of Qwen3 8B. David Otieno sees this with your request."; pill--sent "Waiting for approval"; line "Withdraw"; "Once you're in, change it on This machine."

## MyLooms, art 8fad2047 (top bar shows upchip)
Eyebrow "1 owned | 3 joined"; display "My looms"; side: glass "Find a loom", white "+ Create loom".
Tiles: Looms/1 owned `4`; Served/today `1,158`; Memory/given `24 of 27 GB`; Requests/waiting `2`.
`.mine`: card "Your looms", hint "Served counts today". `.lrow`: itile; name h3; chips mchip, tag, tag--owner or "Member" or "Requested", `.pillbtn` "2 requests"; seats; cell "This machine": pill + hint ("layers 0–15 of 64 · head", "layers 24–43 of 64", dprog + "3.1 of 5 GB"); cell "Served" number; actions line Open + ink Use. Requested row: pill--waiting "Waiting for approval", hint "David Otieno approves requests", Served "–", line "Withdraw".
Side: `.mesh tN` "Downloading / Qwen3 8B", 62%, dprog, "3.1 of 5 GB · Qwen for Classrooms". Card "Waiting for you / Berlin Indie Hackers": who rows "Clara Neumann / 12 min ago · offers 16 GB"; `.go` "Review requests".

## LoomSplit (owner, lan, art 6a2a3ffd)
Eyebrow tag--owner-dark "Owner" | Local network | Private. Display name. mchip, hint "34.8 GB · 64 layers".
Side `.comb-card`: "64 layers", "5 machines · You 0–15"; comb bars, one per layer, height per machine, `on` for yours, `.b` at each machine's first layer, aria "64 layers by machine: You 16, Jonas 14, Lea 18, Priya 10, Tomás 6".
`.dash`: card "Model split" (q "Each machine holds a range of layers.") `.gauge tN`: ticks per layer (`head` first tick, `you`, `alt`), avatars placed on the arc titled "Mira Lindqvist, layers 0–15", centre "Your layers" `16/64` "0–15 · head".
`.tiles--2`: Requests/today `2,418`; Memory given/needs 38 GB `57/38 GB`; Members/of 10 `8/10`; This machine/312 served today pill Serving + "layers 0–15 of 64 · head".
Members table: Member (avatar, name, You, Owner, `.who__s` "Berlin"), Machine ("Apple M3 Pro, 36 GB", "RTX 4090", "2× RTX 3090"), Gives ("9 GB" small "80% of the GPU"), Layers ("0–15" small "8.7 GB"; "none"), Status (Serving, Idle, Downloading, Offline), Remove button (owner, not self).

## LoomCopies (member, internet copies, art 8d493b8c)
Eyebrow "Member | owned by Kenji Watanabe | Internet". hint "12.1 GB · full copy on every machine". Rings: Seats 92%, Your share 8%. Tabs Overview, Use.
Card--night "Request share / today" (q "Every machine holds the full model. The loom shares requests between them."): `.bars` one per machine, % of today's requests, `.on` You; aria lists them.
Tiles: Requests/today `11,236`; Per machine/gpt-oss 20B `12.1 GB`; Members/of 12 `11/12`; This machine/846 served today pill Paused + link "Change in This machine".
Members: Member, Machine, Requests ("Full copy" small "20%"), Status (Serving, Paused, Offline + "last seen 3 h ago", Downloading). No actions for a member.

## LoomInternetSplit (member, art 125594ec)
Eyebrow "Member | owned by Marcus Reid | Internet · Split". hint "19 GB · 64 layers". comb-card "3 machines · You 24–43". Tabs Overview, Use.
Card "Model split" (q "Each machine holds a range of layers. Standbys keep copies."): `.stack`, axis 0/24/44, `.sblk` a/b/c: "Marcus · head" 0–23, "RTX 5090", 7.1 GB; You 24–43; Isabel 44–63. `.stack__now` line labelled You. "Standing by" + avatars.
Tiles: Requests/today `920`; Memory given/needs 22.2 GB `36/22.2 GB`; Members/of 20 `6/20`; This machine/0 served today Serving, "layers 24–43 of 64".
Members: Member, Machine, Gives, Layers, Status incl "Standing by", Offline "last seen 2 days ago". A member sees everyone's Gives.

## LoomShort ("Loom overview, full and short"; owner, art 125594ec)
Rings: Memory 95% (lime), Seats 100% (cyan). hint "Needs 22.2 GB · 64 layers". No comb because nothing is placed.
Card "Memory given" (q "What members chose to give, online or not. The model starts once the machines online cover it."): pill--waiting "Waiting for 1.2 GB", `.dn--s` `21/22.2 GB`. `.segs`: You 18 GB, Jonas 1.5 GB, Priya 1.5 GB (opacity .5), Short 1.2 GB (`--free`).
Hint "Every seat is taken and it's still 1.2 GB short. It starts as soon as the memory is there." Buttons: ink "Give more from this machine" -> Machine; line "Raise the cap" -> Settings.
Members: Member, Machine, Gives, Status: pill Idle + hint "Needs 1.2 GB more"; Remove on others.

## LoomUse (owner, art 6a2a3ffd)
Display--m name. `.use`: card `.chat`: mchip, hint "5 machines serving", q "The machine that answers can read your prompt."; `.chat__log` `li.msg.msg--you|--model`, `.msg__who`, `.bubble` with `code`; `.composer` "Message Qwen3 32B", ink Send.
Card--night "Local API" (q "OpenAI-compatible. Listens on this machine; requests go to the loom."): Endpoint "http://127.0.0.1:4141/v1" Copy; Model "LM-7K3Q-92XD" Copy; API key (q "Lets apps on this machine use your looms. Keep it private.") masked, Show, Copy; curl block + Copy.

## LoomRequests (owner, art 6a2a3ffd)
`.sec-head--on` "Requests" (q "Machines asking to join, and what they offer. They join when you approve."), "2 waiting · 8 of 10 members · 57 of 38 GB given", seats--dark.
`article.card.reqc`: who avatar + name, "12 min ago"; wash band "Offers" `.dn--s` "16 GB" + "80% of the GPU"; `dl.facts` Device, Memory, GPU, OS, Speed "940 ↓ / 110 ↑ Mbps"; `.okchips` "Same network", "Disk"; line Decline, ink Approve.

## LoomSettings (owner, art 6a2a3ffd)
Form "Who can join": Visibility seg Public|Private "Joined by ID only."; "Participant cap" ruler (q "Can't go below the 8 current members.") "10 people"; hint "Anyone can ask to join, with whatever their machine can give. You see their offer in Requests. If every seat is taken and the loom is still short, raise the cap."; ink "Save changes".
Card Ownership: "Transfer to" select + line Transfer; `.confirm--plain` "Make Jonas Weber the owner? You stay a member." Keep | Transfer.
Card "Close this loom": danger "Close loom"; `.confirm` "Stops Qwen3 32B for all 8 members." Keep | "Close for everyone".

## Create, art 125594ec, has live sliders
Eyebrow "New loom | You own it and approve who joins"; display "Create a loom".
`.create`: `form.create__form`:
- Card Loom: Name (placeholder "Berlin Indie Hackers"), One-line description ("What it's for").
- Card Model (q "Memory the model needs. Across the loom, or on each member with Copies."): `.mcards`: 6 `label.mcard tN`, radio, tick when on, `.two` name, `.dn--m` "~22.2 GB", "19 GB download". Mock catalogue: 7.3/5, 10.6/8.2, 13.6/12.1, 22.2/19, 27.4/25.1, 38/34.8.
- Card "Who can join": Network seg Local network|Internet "Join from anywhere." (q "Machines join from anywhere. Layout sets how they hold the model."); Layout seg Copies|Split ("Each machine holds the part it gives." / "A full copy on every machine."); Visibility seg Public|Private "Listed in Discover."; "Participant cap" ruler min 2 max 64 "3 people".
- Card "What you give" (q "There are no minimums. You choose, then each member chooses before they join. You can change this later on This machine."), hint machine. Split: slider min 1, max top, step .5, tick at free; "That's 81% of what Qwen3.8 27B needs."; warn over free "Other looms take 23.3 of 27 GB. Past 3.7 GB this loom waits until you pause or lower one."; row "An equal share is 7.5 GB" + Use. Copies: "A full copy always takes X GB."; warn "Other looms take 23.3 of 27 GB. This loom waits until you pause or lower one."; too big warn "A full copy takes 38 GB and this machine can use 27 GB. Use Split." (hides Create). GPU slider as above.
- `.go--big` "Create loom".
Aside "Preview in Discover": `.lc` preview: tag, chip, owner, seats 1/cap, split dprog + legend "18 of 22.2 GB given"/"4.2 GB to go" or "Has enough"; copies "A full copy on each machine"; foot hint "Each machine sees what it can give" + fake Join.
`.capacity` card: title "18 of 22.2 GB given" / "A full copy on every machine" (q "Members bring what they choose. Nothing checks that the seats add up to the model."); segs You + Still needed; hint: copies "Each member gives about X GB. A machine that can't hold it can't join."; short "It starts when members bring 4.2 GB more. 2 seats left."; enough "You cover the whole model. It runs on this machine until members join."; split also "Seats don't promise memory. If every seat is taken and it's still short, raise the cap or ask members to give more."
Logic: LIMIT 27, FREE 3.7; top = min(LIMIT, floor(gb*2)/2); mem = clamp(s.mem ?? 18, 1, top); fair = clamp(round(gb/cap*2)/2, 1, top); left = max(0, gb-mem); tooBig = copies && gb > LIMIT.

## Created, art 125594ec, `.done`
Display "Neukölln Writers' Room / is ready". `.idbox.gl`: "Loom ID" (q "Also listed in Discover."), `.dn--l` "LM-4T7K-9WQE", Copy. Hint 15px "You give 18 of the 22.2 GB it needs. It starts when members bring 4.2 GB more." white "Open loom", glass "Create another".

## Machine, art 8fad2047; deck art f69afa97
Eyebrow online "Online"; display machine name. `.netp.gl`: Download 480 Mbps, Upload 42 Mbps, Latency 18 ms, ruler to 100 ms, "Today, 09:12", glass "Run again".
`.tiles--5`: CPU/Apple M3 Pro `12 cores`; GPU/Apple M3 Pro `27 GB` (q "The GPU can use up to 27 of the 36 GB unified memory."); Memory/unified `36 GB`; System/macOS `15.4`; Disk/free `412 GB`.
Card "Memory" (q "What each running loom may use. Paused looms give theirs back."), `23.3/27 GB` (q "Up to 80% of RAM. Macs stop at what the GPU can use. Machines with their own GPU give its memory in full, or 80% of RAM on the CPU."). `.segs` per running loom + Free. Hint "While running · paused: Long Context Lab · 36 GB installed: 80% would be 28.8 GB, this Mac's GPU can use 27 GB".
`.deck`: "Model configuration" "per loom". `.cfg.gl.gl--deep tN`: h3 loom; mchip, tag, hint "layers 0–15 of 64" or "Full copy"; pill status. Fields:
- Memory slider "Memory to give" 9 GB; "Layers follow the memory you give."; "Using 8.7 GB now. Up to 12.5 GB, other looms take 14.3 GB." (Copies: value only, "A full copy always takes 13.6 GB."; warn "Only 3.7 GB free. Pause another loom to resume this one.")
- GPU slider "GPU to give" (q "Shareloom never uses more of the GPU than this.")
- "When to run" seg--dark seg--s Always | Only when plugged in | Only when idle; hints "Pauses on battery." "Whenever this machine is on." "After 5 minutes without input."
- "Pause" (q "Paused looms free their memory.") sw "Pause in this loom".
"Model files on disk" `.gl--deep` table: Loom, Model ("Qwen3 32B, full copy"), On disk ("3.1 of 5 GB"); foot Total, "412 GB free", 69 GB.

## MachineMemory ("This machine, memory cases"), art 8fad2047, hero--flush, sheet--flat, states reference
Cases: 32 GB PC no GPU "Up to 25.6 GB", "32 GB installed. Looms can take up to 80%.", "Above 19.2 GB this machine may feel slow."; 16 GB PC no GPU "Up to 12.8 GB", "Above 9.6 GB this machine may feel slow.", "Other apps are using 6 GB right now."; 16 GB Mac "Up to 11.8 GB", "16 GB installed. 80% would be 12.8 GB, this Mac's GPU can use 11.8 GB.", Idle "Other looms take 10.6 of 11.8 GB. Pause one."; PC 64 GB RAM + 8 GB GPU "Up to 8 GB on the GPU, or 51.2 GB on the CPU", two meters GPU memory and RAM, tag "On the CPU", "Past 8 GB this machine runs on its CPU. Much slower, for the whole loom.".
"Changing what you give": "Was 9 GB. Up to 12.5 GB, other looms take 14.3 GB."; confirm "Reloads Qwen3 32B for all 5 machines." Keep | Reload; Idle "Needs 4 GB more online", "Suggested: 11 GB" Use.
"When memory runs out": `31/27 GB`, warn "Over by 4 GB. Lower one or pause it. Qwen for Classrooms waits until then."; pill Paused + hint "Low memory", "Resumes when this machine has room."

## Hero art by blob id (full ids; files are art/<id>.jpg)
- 8fad2047ae5397989c29132d8aa67311: Discover, MyLooms, Machine, Foundations, JoinCases, MachineMemory
- 125594ec29fd017ddd64cd348e9d59be: JoinCheck, Create, Created, LoomInternetSplit, LoomShort (thread 3 on the last ones)
- 672252f92350654b4e6a774de548ce35: JoinRunning (thread 4)
- 6a2a3ffd177986e54efdb64e2dd11043: LoomSplit, LoomUse, LoomRequests, LoomSettings, JoinFailed, Foundations' type sample (thread 5)
- 8d493b8cb009edaddbea3747ea814221: LoomCopies (thread 2)
- 939ed3cd17f2408a9b4f7666ea7c725c: Main, SignInCreate (sign-in art)
- f69afa972b1fe34e1fd1e2d397a37198: Machine's deck
- 1db54b296e4a5b2351afafa342ea7642, de4720a513fd4048bb7aa32416bf70e1: not referenced by any artboard read; likely threads 0 and 1 (unverified: look at them).
Public fetch, no auth: https://d9ec4747-1fd7-4254-af95-9102a5a44a54.frame.claudeusercontent.com/_blob/<id>
