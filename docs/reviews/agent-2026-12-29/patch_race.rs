//! 在新建的临时目录内模拟编辑器在 plan 和 apply 之间写入同一文件。
use laji_edit::{apply, FileOp, Hunk, PatchSet};
use std::{env, fs};

fn main() {
    let dir = env::temp_dir().join(format!("laji-plan-probe-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let file = dir.join("sample.txt");
    fs::write(&file, "state=initial\n").unwrap();
    let patch = PatchSet {
        ops: vec![FileOp::Replace {
            path: "sample.txt".into(),
            hunks: vec![Hunk {
                old: "state=initial".into(),
                new: "state=agent".into(),
                replace_all: false,
            }],
        }],
    };
    let planned = patch.plan(&dir).unwrap();
    fs::write(&file, "state=initial\nexternal=keep\n").unwrap();
    let applied = apply(planned).is_ok();
    let content = fs::read_to_string(&file).unwrap();
    println!("apply_ok={applied}, after={content:?}");
    fs::remove_file(file).unwrap();
    fs::remove_dir(dir).unwrap();
    assert!(content.contains("external=keep"), "external edit lost");
}
