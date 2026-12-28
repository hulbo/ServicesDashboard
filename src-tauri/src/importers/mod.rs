//! 프로젝트 폴더를 스캔해 서비스 후보를 만든다.
//!
//! - IntelliJ 실행 구성: `.run/*.run.xml`, `.idea/runConfigurations/*.xml`, `.idea/workspace.xml`
//! - `package.json` scripts
//! - Spring Boot 모듈 (Gradle `settings.gradle` / Maven `pom.xml`)
//! - 테스트 클래스 (`src/test`): IntelliJ 구성이 아직 없어도 클래스 옆 실행 버튼과 같은 구성을 만든다
//!
//! 원본 파일은 읽기만 한다.

mod intellij;
mod project;
mod scanners;
pub mod shared;
mod util;
mod vscode;

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::json;

use crate::launch::{self, LaunchContext};
use crate::model::{Service, ServiceKind, Workspace};
use crate::runtime::RuntimeInfo;

pub use project::Project;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Intellij,
    Npm,
    Gradle,
    Maven,
    Vscode,
    Shared,
    /// 소스에서 찾은 테스트 클래스
    Test,
}

/// 원본의 복합 구성(IntelliJ Compound, VS Code compounds, 공유 파일 프리셋)
#[derive(Debug, Clone)]
pub struct RawPreset {
    pub key: String,
    pub name: String,
    pub origin: String,
    /// 구성 이름 (공유 파일은 후보 키)
    pub members: Vec<String>,
    pub source: SourceKind,
}

/// 실행 프리셋 후보: 멤버는 후보 키로 가리킨다
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetCandidate {
    pub key: String,
    pub name: String,
    pub origin: String,
    pub members: Vec<String>,
    /// 찾지 못한 구성 이름
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    /// 원본을 가리키는 고유 키 (다시 동기화할 때 같은 후보를 찾는 데 쓴다)
    pub key: String,
    pub source: SourceKind,
    /// 사람이 읽는 출처 (예: `.run/Portal.run.xml`, `front/portal/package.json`)
    pub origin: String,
    /// 그룹 이름 (IntelliJ 폴더 등)
    pub group: Option<String>,
    pub service: Service,
    /// npm 후보: 고를 수 있는 스크립트
    pub scripts: Vec<String>,
    /// Spring 후보: 프로파일 후보
    pub profiles: Vec<String>,
    pub warnings: Vec<String>,
    /// 기본으로 체크할지
    pub recommended: bool,
    pub command: Option<String>,
    pub command_error: Option<String>,
    /// 원본 파일을 마지막으로 고친 때 (Unix ms, 테스트 클래스 후보)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub root: String,
    pub suggested_var: String,
    pub candidates: Vec<Candidate>,
    pub presets: Vec<PresetCandidate>,
    pub warnings: Vec<String>,
}

pub struct ScanContext<'a> {
    pub runtimes: &'a [RuntimeInfo],
    pub jetbrains_dirs: &'a [PathBuf],
    pub user_home: Option<PathBuf>,
    pub gradle_init_script: &'a Path,
}

impl Candidate {
    fn new(key: String, source: SourceKind, origin: String, service: Service) -> Self {
        Candidate {
            key,
            source,
            origin,
            group: None,
            service,
            scripts: Vec::new(),
            profiles: Vec::new(),
            warnings: Vec::new(),
            recommended: false,
            command: None,
            command_error: None,
            modified: None,
        }
    }

    /// 중복 판단용: 이름·그룹·출처를 뺀 실행 정의
    fn fingerprint(&self) -> String {
        let mut s = self.service.clone();
        s.id.clear();
        s.name.clear();
        s.extra.remove("source");
        serde_json::to_string(&s).unwrap_or_default()
    }

    /// 같은 대상을 실행하는지 (IntelliJ 구성과 스캐너 후보의 중복 제거용)
    fn target(&self) -> Option<String> {
        let s = &self.service;
        match s.kind {
            ServiceKind::GradleBoot => Some(format!(
                "gradle|{}|{}",
                s.gradle.as_ref().and_then(|g| g.project.clone()).unwrap_or_default(),
                s.main_class.clone().unwrap_or_default()
            )),
            ServiceKind::MavenBoot => Some(format!(
                "maven|{}|{}",
                s.maven.as_ref().and_then(|m| m.module.clone()).unwrap_or_default(),
                s.main_class.clone().unwrap_or_default()
            )),
            ServiceKind::Npm => s.cwd.as_ref().map(|c| format!("npm|{}", c.to_lowercase().trim_end_matches('/'))),
            ServiceKind::Gradle => s.gradle.as_ref().and_then(gradle_test_target),
            ServiceKind::Maven => s.maven.as_ref().and_then(maven_test_target),
            _ => None,
        }
    }
}

pub fn scan(root: &Path, ctx: &ScanContext) -> Result<ScanResult, String> {
    if !root.is_dir() {
        return Err(format!("폴더가 없습니다: {}", root.display()));
    }
    let root = std::fs::canonicalize(root).map(|p| strip_verbatim(&p)).unwrap_or_else(|_| root.to_path_buf());
    let mut warnings = Vec::new();
    let project = Project::detect(&root, ctx, &mut warnings);

    let (mut intellij, mut raw_presets) = intellij::collect(&project, ctx, &mut warnings);
    // 같은 이름·같은 정의가 .run과 workspace.xml에 모두 있으면 하나만 남긴다
    let mut seen = HashSet::new();
    intellij.retain(|c| seen.insert(format!("{}|{}", c.service.name, c.fingerprint())));

    // IntelliJ 구성과 같은 대상을 실행하는 스캐너 후보는 뺀다.
    // 메인 클래스 없이 모듈만 지정한 IntelliJ 구성(Gradle bootRun 등)은 그 모듈 전체를 덮는다.
    let covered: HashSet<String> = intellij.iter().filter_map(Candidate::target).collect();
    let covered_modules: HashSet<String> = covered
        .iter()
        .filter_map(|t| t.rsplit_once('|').filter(|(_, main)| main.is_empty()).map(|(m, _)| m.to_string()))
        .collect();
    let mut scanned = scanners::npm(&project);
    scanned.extend(scanners::spring(&project, ctx));
    scanned.extend(scanners::tests(&project));
    scanned.retain(|c| match c.target() {
        Some(t) => !covered.contains(&t) && !t.rsplit_once('|').is_some_and(|(m, _)| covered_modules.contains(m)),
        None => true,
    });

    let (shared, shared_presets) = shared::collect(&root, &mut warnings);
    let (mut vscode, vscode_presets) = vscode::collect(&project, &mut warnings);
    raw_presets.extend(vscode_presets);
    raw_presets.extend(shared_presets);

    // 기본 선택: 공유 파일 > IntelliJ > VS Code > 스캐너
    let has_shared = !shared.is_empty();
    let has_intellij = intellij.iter().any(|c| c.recommended);
    if has_shared {
        intellij.iter_mut().for_each(|c| c.recommended = false);
    }
    if has_shared || has_intellij {
        vscode.iter_mut().for_each(|c| c.recommended = false);
    }
    if has_shared || has_intellij || vscode.iter().any(|c| c.recommended) {
        for c in &mut scanned {
            c.recommended = false;
        }
    }

    let mut candidates: Vec<Candidate> = shared.into_iter().chain(intellij).chain(vscode).chain(scanned).collect();
    let root_str = util::to_slash(&root);
    for c in &mut candidates {
        c.service.extra.insert(
            "source".into(),
            json!({ "kind": c.source, "root": root_str, "key": c.key, "origin": c.origin }),
        );
        preview(c, &root, ctx);
    }

    let presets = raw_presets
        .into_iter()
        .map(|p| {
            let mut members = Vec::new();
            let mut missing = Vec::new();
            for m in &p.members {
                match candidates.iter().find(|c| &c.key == m || (c.source == p.source && &c.service.name == m)) {
                    Some(c) if !members.contains(&c.key) => members.push(c.key.clone()),
                    Some(_) => {}
                    None => missing.push(m.clone()),
                }
            }
            PresetCandidate { key: p.key, name: p.name, origin: p.origin, members, missing }
        })
        .collect();

    Ok(ScanResult { suggested_var: util::var_name_for(&root), root: root_str, candidates, presets, warnings })
}

/// 테스트 클래스 하나를 실행하는 Gradle 구성이면 `gradle-test|모듈|클래스` (IntelliJ: `:apps:api:test --tests "a.B"`)
fn gradle_test_target(g: &crate::model::GradleOpts) -> Option<String> {
    let unquote = |v: &str| v.trim_matches(|c| c == '"' || c == '\'').to_string();
    let filters: Vec<String> =
        g.tasks.iter().enumerate().filter(|(_, t)| *t == "--tests").filter_map(|(i, _)| g.tasks.get(i + 1)).map(|v| unquote(v)).collect();
    let [class] = filters.as_slice() else { return None };
    let tasks: Vec<&String> = g.tasks.iter().filter(|t| !t.starts_with('-') && unquote(t) != *class).collect();
    let [task] = tasks.as_slice() else { return None };
    let module = match task.rsplit_once(':') {
        Some((m, "test")) => m.to_string(),
        None if task.as_str() == "test" => g.project.clone().unwrap_or_default(),
        _ => return None,
    };
    Some(format!("gradle-test|{module}|{class}"))
}

/// 테스트 클래스 하나를 실행하는 Maven 구성이면 `maven-test|모듈|클래스`
fn maven_test_target(m: &crate::model::MavenOpts) -> Option<String> {
    if m.goals != ["test"] {
        return None;
    }
    let class = m.options.iter().find_map(|o| o.strip_prefix("-Dtest="))?;
    Some(format!("maven-test|{}|{class}", m.module.clone().unwrap_or_default()))
}

/// 후보의 실제 실행 명령을 미리 계산한다 (오류도 그대로 보여 준다).
fn preview(c: &mut Candidate, root: &Path, ctx: &ScanContext) {
    let ws = Workspace::empty("scan");
    let result = launch::build(
        &LaunchContext {
            workspace: &ws,
            workspace_dir: root,
            gradle_init_script: ctx.gradle_init_script,
            runtimes: ctx.runtimes,
            debug: false,
            java_classpath: None,
            capture: None,
        },
        &c.service,
    );
    match result {
        Ok(spec) => c.command = Some(spec.display),
        Err(e) => c.command_error = Some(e),
    }
}

/// Windows canonicalize가 붙이는 `\\?\` 접두사를 뗀다.
fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

#[cfg(test)]
mod tests;
