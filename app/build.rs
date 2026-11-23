fn main() {
    // 미리보기 → 앱 통로 (ticket browser-tab-full) — 인라인 플러그인 명령은 원격 출처에서 항상 ACL 검사를 거친다. 앱 커맨드를
    // AppManifest 로 옮기지 않고(옮기면 기존 앱 커맨드 전부가 ACL 대상이 된다) 미리보기 웹뷰에만 이 두 명령을 연다
    // (capabilities/preview.json)
    tauri_build::try_build(tauri_build::Attributes::new().plugin(
        "sl-preview",
        tauri_build::InlinedPlugin::new()
            .commands(&["key", "signal"])
            .default_permission(tauri_build::DefaultPermissionRule::AllowAllCommands),
    ))
    .expect("tauri build");
}
