//! The JSON commands the page uses, as described in ARCHITECTURE.md.

use cozy_mahjong::json::{parse_json, JsonVal};
use cozy_mahjong::wasm_api::Engine;

fn raw(engine: &mut Engine, request: &str) -> JsonVal {
    parse_json(&engine.handle_json(request)).expect("valid JSON")
}

#[track_caller]
fn call(engine: &mut Engine, request: &str) -> JsonVal {
    let reply = raw(engine, request);
    assert_eq!(reply.get("ok"), Some(&JsonVal::Bool(true)), "{request}: {reply:?}");
    reply
}

#[track_caller]
fn refused(engine: &mut Engine, request: &str) {
    let reply = raw(engine, request);
    assert_eq!(reply.get("ok"), Some(&JsonVal::Bool(false)), "{request}");
    assert!(reply.get_str("error").is_some_and(|e| !e.is_empty()));
}

fn actions(s: &JsonVal) -> Vec<u64> {
    s.get_array("legal_actions").unwrap().iter().map(|a| a.get("action").unwrap().as_f64().unwrap() as u64).collect()
}

fn over(s: &JsonVal) -> bool {
    s.get("match").unwrap().get("over") == Some(&JsonVal::Bool(true))
}

fn hides_hands(s: &JsonVal) -> bool {
    s.get_array("opponents").unwrap().iter().all(|o| o.get("hand") == Some(&JsonVal::Null))
}

#[test]
fn a_hand_plays_replays_and_reviews() {
    for preset in ["classic", "casual"] {
        let start = format!(r#"{{"cmd":"new_game","preset":"{preset}","seed":11,"bot_tier":2,"coach":false,"length":1}}"#);
        let run = || {
            let mut engine = Engine::default();
            let (mut s, mut n) = (call(&mut engine, &start), 0);
            let mut seen = vec![format!("{s:?}").len()];
            while !over(&s) {
                assert!(hides_hands(&s));
                let legal = actions(&s);
                s = call(&mut engine, &format!(r#"{{"cmd":"step","action":{}}}"#, legal[n % legal.len()]));
                seen.push(format!("{s:?}").len());
                n += 1;
            }
            (engine, n, seen)
        };
        let (mut engine, n, seen) = run();
        assert_eq!(seen, run().2, "the same seed and moves replay the same game");
        let review = loop {
            let r = call(&mut engine, r#"{"cmd":"review"}"#);
            if r.get("pending").unwrap().as_f64() == Some(0.0) {
                break r;
            }
        };
        assert_eq!(review.get_array("decisions").unwrap().len(), n);
        for ply in ["1.5", "4294967296", "-1", "\"2\"", "null"] {
            refused(&mut engine, &format!(r#"{{"cmd":"branch_from","ply":{ply}}}"#));
        }
        assert_eq!(call(&mut engine, r#"{"cmd":"branch_from","ply":1}"#).get_str("mode"), Some("branch"));
        assert!(over(&call(&mut engine, r#"{"cmd":"resume"}"#)));
    }
}

#[test]
fn rated_games_give_nothing_away() {
    let mut engine = Engine::default();
    refused(&mut engine, r#"{"cmd":"new_game","rated":true,"min_faan":0}"#);
    let s = call(&mut engine, r#"{"cmd":"new_game","seed":5,"rated":true,"coach":true}"#);
    assert!(hides_hands(&s) && s.get("coach") == Some(&JsonVal::Null));
    for cmd in ["analyze", "review", "take_over"] {
        refused(&mut engine, &format!(r#"{{"cmd":"{cmd}"}}"#));
    }
    refused(&mut engine, r#"{"cmd":"branch_from","ply":0}"#);
    assert!(over(&call(&mut engine, r#"{"cmd":"resign"}"#)));
}

#[test]
fn every_puzzle_opens_and_accepts_its_answer() {
    let mut engine = Engine::default();
    let list = call(&mut engine, r#"{"cmd":"list_puzzles"}"#);
    for p in list.get_array("puzzles").unwrap() {
        let id = p.get_str("id").unwrap();
        let s = call(&mut engine, &format!(r#"{{"cmd":"start_puzzle","id":"{id}"}}"#));
        let answer = call(&mut engine, r#"{"cmd":"reveal_puzzle"}"#).get("solution").unwrap().as_f64().unwrap() as u64;
        assert!(actions(&s).contains(&answer), "{id}");
        let solved = call(&mut engine, &format!(r#"{{"cmd":"solve_puzzle","action":{answer}}}"#));
        assert_eq!(solved.get("correct"), Some(&JsonVal::Bool(true)), "{id}");
    }
}

#[test]
fn bad_requests_are_refused() {
    let mut engine = Engine::default();
    for request in [
        "", "{", "[]", "7", r#"{"cmd":7}"#, r#"{"cmd":"nope"}"#, r#"{"cmd":"step","action":0}"#,
        r#"{"cmd":"new_game","seed":"abc"}"#, r#"{"cmd":"new_game","seed":-1}"#, r#"{"cmd":"new_game","seed":1.5}"#,
        r#"{"cmd":"new_game","bot_tier":9}"#, r#"{"cmd":"new_game","min_faan":2}"#, r#"{"cmd":"new_game","preset":"x"}"#,
    ] {
        refused(&mut engine, request);
    }
    call(&mut engine, r#"{"cmd":"new_game"}"#);
    refused(&mut engine, r#"{"cmd":"step","action":300}"#);
    refused(&mut engine, r#"{"cmd":"step"}"#);
}
