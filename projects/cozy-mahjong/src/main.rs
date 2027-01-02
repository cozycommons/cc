//! Command line for matches and training data. Run without arguments for usage.

use cozy_mahjong::arena::{self, Player};
use cozy_mahjong::rng::Rng;
use cozy_mahjong::score::Rules;
use cozy_mahjong::{belief, bots, coach, export, net, plan, puzzles, rollout, stats};
use std::collections::HashMap;

const USAGE: &str = "mj-arena <command> [--key value]...

  Players: a tier 0 to 3, quick, search:WORLDS[:CANDIDATES], or net:FILE.

  h2h    --a PLAYER --b PLAYER [--rules classic|casual] [--flowers 1] [--min 3] [--deals 2000] [--seed N]
         [--lineup 1|3] [--z 2.576] [--threads 8]
         Plays A against B on rotated deals. Lineup 1 seats one A with three B, lineup 3 the reverse.

  ladder --players PLAYER,PLAYER,... [--rules ...] [--matches 2000] [--seed N] [--start 1000] [--threads 8]
         Rates each player against the one before it, from first places in East-round matches.

  tune   [--base quick|3] [--rules ...] [--deals 1500] [--minutes 8] [--seed N] [--threads 8]
         Fits the planner's knobs by self-play and prints them.

  export --out FILE [--deals 2000] [--seed N] [--worlds 8] [--share 1] [--imagine 1] [--threads 8]
         Plays hands under random rules and writes labeled decisions. See python/data.py.
         Labels are playouts from the real hidden hands, or with --imagine 1 from hands sampled as the coach does.

  stats  --a PLAYER [--rules ...] [--hands 20000] [--seed N] [--threads 8]
         Four copies of one player: winning hands, risky discards and winning chances.

  belief [--rules ...] [--hands 2000] [--choices WORLDS] [--seed N] [--threads 8]
         Compares the hidden hands that playouts imagine with the real ones, or with --choices, what search expects
         from overruling the planner with what the real hands give.

  parity --model FILE --cases FILE
         Compares this network code with PyTorch on recorded positions.

  puzzles [--worlds 3000] [--rivals 3] [--only ID]
         Checks every puzzle answer against its strongest rivals with deep playouts.";

struct Args(HashMap<String, String>);

impl Args {
    fn text<'a>(&'a self, key: &str, default: &'a str) -> &'a str {
        self.0.get(key).map_or(default, |v| v)
    }

    fn get<T: std::str::FromStr>(&self, key: &str, default: T) -> T {
        self.0.get(key).map_or(default, |v| v.parse().ok().unwrap_or_else(|| fail(&format!("bad --{key} {v}"))))
    }

    fn rules(&self) -> Rules {
        let base = match self.text("rules", "classic") {
            "classic" => Rules::CLASSIC,
            "casual" => Rules::CASUAL,
            other => fail(&format!("unknown rules {other}")),
        };
        Rules { flowers: self.get("flowers", 1) != 0, min_faan: self.get("min", base.min_faan), ..base }
    }
}

fn fail(message: &str) -> ! {
    eprintln!("{message}\n\n{USAGE}");
    std::process::exit(64)
}

fn load(path: &str) -> net::Net {
    let bytes = std::fs::read(path).unwrap_or_else(|e| fail(&format!("{path}: {e}")));
    net::Net::parse(&bytes).unwrap_or_else(|e| fail(&format!("{path}: {e}")))
}

fn player(name: &str) -> Box<Player<'static>> {
    if let Some(spec) = name.strip_prefix("search:") {
        let mut parts = spec.split(':').map(|n| n.parse().unwrap_or_else(|_| fail(&format!("bad player {name}"))));
        let (worlds, most) = (parts.next().unwrap(), parts.next().unwrap_or(5));
        return Box::new(move |h, rng| bots::choose_by_search(h, worlds, most, rng));
    }
    if let Some(path) = name.strip_prefix("net:") {
        let net = load(path);
        return Box::new(move |h, _| net.choose(h));
    }
    let style = match name {
        "quick" => bots::QUICK,
        tier => bots::style(tier.parse().unwrap_or_else(|_| fail(&format!("bad player {name}")))),
    };
    Box::new(move |h, rng| bots::choose(h, &style, rng))
}

fn main() {
    let mut raw = std::env::args().skip(1);
    let command = raw.next().unwrap_or_else(|| fail("missing command"));
    let mut args = Args(HashMap::new());
    while let Some(key) = raw.next() {
        let Some(key) = key.strip_prefix("--") else { fail(&format!("unexpected {key}")) };
        let value = raw.next().unwrap_or_else(|| fail(&format!("--{key} needs a value")));
        args.0.insert(key.into(), value);
    }
    let threads = args.get("threads", 8);
    match command.as_str() {
        "h2h" => {
            let (a, b) = (player(args.text("a", "3")), player(args.text("b", "2")));
            let lineup = args.get("lineup", 1);
            let start = std::time::Instant::now();
            let t = arena::run(&args.rules(), args.get("seed", 1_000_000), args.get("deals", 2000), lineup, [&*a, &*b], threads);
            println!("{}", t.report(args.get("z", 2.576), lineup));
            println!("  {:.1} s", start.elapsed().as_secs_f64());
        }
        "stats" => {
            let player = player(args.text("a", "3"));
            print!("{}", stats::run(&args.rules(), args.get("seed", 3_000_000), args.get("hands", 20000), &*player, threads));
        }
        "belief" => {
            let (rules, seed, hands) = (args.rules(), args.get("seed", 600_000_000), args.get("hands", 2000));
            match args.get("choices", 0) {
                0 => print!("{}", belief::run(&rules, seed, hands, threads)),
                worlds => print!("{}", belief::choices(&rules, seed, hands, worlds, threads)),
            }
        }
        "ladder" => {
            let names: Vec<&str> = args.text("players", "0,1,2,3").split(',').collect();
            let (mut rating, mut seed): (f64, u64) = (args.get("start", 1000.0), args.get("seed", 2_000_000));
            let matches = args.get("matches", 2000);
            println!("{}: {rating:.0}", names[0]);
            for pair in names.windows(2) {
                let (old, new) = (player(pair[0]), player(pair[1]));
                let (gap, error) = arena::rating_gap(&args.rules(), seed, matches, &*new, &*old, threads);
                rating += gap;
                seed += 2 * matches;
                println!("{}: {rating:.0}  ({gap:+.0} +-{error:.0})", pair[1]);
            }
        }
        "export" => {
            let job = export::Job {
                first_seed: args.get("seed", 1),
                deals: args.get("deals", 2000),
                worlds: args.get("worlds", 8),
                share: args.get("share", 1.0),
                imagine: args.get("imagine", 0) != 0,
                threads,
            };
            let out = args.0.get("out").unwrap_or_else(|| fail("export needs --out"));
            let rows = export::run(&job, out).unwrap_or_else(|e| fail(&e.to_string()));
            println!("{rows} decisions in {out}");
        }
        "parity" => {
            let file = |key: &str| std::fs::read(args.text(key, "")).unwrap_or_else(|e| fail(&format!("--{key}: {e}")));
            let worst = net::parity(&file("model"), &file("cases")).unwrap_or_else(|e| fail(&e));
            println!("largest difference {worst:.6}");
            if worst > 1e-3 {
                std::process::exit(1);
            }
        }
        "tune" => tune(&args, threads),
        "puzzles" => check_puzzles(args.get("worlds", 3000), args.get("rivals", 3), args.text("only", "")),
        other => fail(&format!("unknown command {other}")),
    }
}

fn check_puzzles(worlds: usize, rivals: usize, only: &str) {
    for p in puzzles::ALL.iter().filter(|p| only.is_empty() || p.id == only) {
        let h = p.position();
        // A quick look finds the strongest rivals. Then every finalist plays the same number of worlds.
        let first = rollout::search(&h, &h.legal(), 60, &mut Rng::from_seed(1));
        let rivals = first.iter().map(|e| e.action).filter(|a| !p.answers.contains(a)).take(rivals);
        let finalists: Vec<_> = p.answers.iter().copied().chain(rivals).collect();
        let found = rollout::compare(&h, &finalists, worlds, rollout::imagine, &mut Rng::from_seed(2));
        // Defense answers often tie in chips. An answer is wrong only if a rival is clearly better.
        let answer = found.iter().find(|e| p.answers.contains(&e.action)).unwrap();
        let lag = found[0].mean_gain() - answer.mean_gain();
        let clear = 2.0 * found[0].gain_error(&h).hypot(answer.gain_error(&h));
        let verdict = if p.answers.contains(&found[0].action) { "ok   " } else if lag < clear { "tie  " } else { "WRONG" };
        println!("{verdict} {}", p.id);
        for e in &found {
            let label = coach::action_text(&h, e.action).0;
            println!("        {label:28} {:+.2} +-{:.2} win {:.1}% deal-in {:.1}%", e.mean(), e.standard_error(), 100.0 * e.win_rate(), 100.0 * e.deal_in_rate());
        }
    }
}

/// Hill climbing: a mutant must beat the champion clearly on fresh deals, then again on another set.
fn tune(args: &Args, threads: usize) {
    let rules = args.rules();
    let deals: u64 = args.get("deals", 1500);
    let mut seed: u64 = args.get("seed", 500_000_000);
    let mut rng = Rng::from_seed(seed);
    let quick = args.text("base", "quick") == "quick";
    let base = if quick { bots::QUICK } else { bots::style(3) };
    let start = plan::brain(&rules).knobs;
    let mut best = start;
    let player = |knobs: [f32; plan::KNOBS]| {
        let brain: &'static plan::Brain = Box::leak(Box::new(plan::Brain::new(knobs)));
        move |h: &cozy_mahjong::state::Hand, rng: &mut Rng| bots::choose(h, &bots::Style { brain: Some(brain), ..base }, rng)
    };
    let mut duel = |a, b, deals| {
        seed += deals;
        arena::run(&rules, seed, deals, 1, [&player(a), &player(b)], threads)
    };
    let clock = std::time::Instant::now();
    let minutes: f64 = args.get("minutes", 8.0);
    let (mut tried, mut kept) = (0, 0);
    while clock.elapsed().as_secs_f64() < 60.0 * minutes {
        let mut next = best;
        let size = [0.08, 0.2, 0.4][rng.gen_range(3)];
        for (i, k) in next.iter_mut().enumerate() {
            // The quick player never reads the boosts (7 to 9). The full planner leaves the shared knobs alone.
            let used = if quick { !(7..10).contains(&i) } else { matches!(i, 7..10 | 12 | 13) };
            if used && rng.next_f32() < 0.35 {
                *k *= (size * rng.next_normal()).exp() as f32;
            }
        }
        // Chances stay chances.
        next[..7].iter_mut().for_each(|k| *k = k.min(0.995));
        tried += 1;
        let first = duel(next, best, deals);
        if first.mean() < 1.2 * first.standard_error() {
            continue;
        }
        let again = duel(next, best, deals * 2);
        if again.mean() > 1.5 * again.standard_error() {
            best = next;
            kept += 1;
            println!("{:5.0} s  kept {kept} of {tried}  +{:.2} +-{:.2}  {best:?}", clock.elapsed().as_secs_f64(), again.mean(), again.standard_error());
        }
    }
    let total = duel(best, start, 4 * deals);
    println!("against the start: {}\n{best:?}", total.report(2.576, 1));
}
