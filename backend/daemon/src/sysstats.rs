//! systemStats RPC (와이어 v52) — 세션 머신의 CPU·메모리·디스크 (ticket statusbar-overhaul). 상태 표시줄이 2초마다 묻는다.
//! CPU 는 직전 호출과의 차이로 구하므로 첫 호출은 값이 없다. 읽지 못한 값은 null 이고 프런트가 그 항목을 숨긴다.
//! 값은 머신 전체 기준이다 — 컨테이너 안에서도 /proc 가 보여 주는 값을 그대로 쓰고 cgroup 제한은 보지 않는다.

use serde_json::{json, Value};
use std::sync::Mutex;

/// 직전 CPU 시간과 그때 낸 값 — 호출이 몰려 시간이 흐르지 않았으면 직전 값을 그대로 낸다
static LAST_CPU: Mutex<Option<(u64, u64, Option<f64>)>> = Mutex::new(None);

pub(crate) fn snapshot() -> Value {
    let cpu = cpu_times().and_then(cpu_percent);
    let mem = mem_bytes();
    let disk = disk_bytes();
    json!({
        "cpu": cpu,
        "memUsed": mem.map(|(used, _)| used),
        "memTotal": mem.map(|(_, total)| total),
        "diskMount": disk.as_ref().map(|d| d.0.clone()),
        "diskUsed": disk.as_ref().map(|d| d.1),
        "diskFree": disk.as_ref().map(|d| d.2),
        "diskTotal": disk.as_ref().map(|d| d.3),
    })
}

fn cpu_percent((total, idle): (u64, u64)) -> Option<f64> {
    let mut last = LAST_CPU.lock().unwrap_or_else(|e| e.into_inner());
    let percent = match *last {
        Some((prev_total, _, prev_percent)) if total <= prev_total => prev_percent,
        Some((prev_total, prev_idle, _)) => {
            let dt = total - prev_total;
            let busy = dt.saturating_sub(idle.saturating_sub(prev_idle));
            Some(busy as f64 * 100.0 / dt as f64)
        }
        None => None,
    };
    *last = Some((total, idle, percent));
    percent
}

/// /proc/stat 첫 줄 → (전체, 유휴). guest 는 user 에 이미 들어 있어 앞 8칸만 더한다. iowait 는 유휴로 친다 (top 동일)
#[cfg(any(target_os = "linux", test))]
fn parse_proc_stat(text: &str) -> Option<(u64, u64)> {
    let line = text.lines().next()?;
    let mut parts = line.split_ascii_whitespace();
    if parts.next()? != "cpu" {
        return None;
    }
    let v: Vec<u64> = parts.take(8).map_while(|x| x.parse().ok()).collect();
    if v.len() < 5 {
        return None;
    }
    Some((v.iter().sum(), v[3] + v[4]))
}

/// /proc/meminfo → (사용, 전체). 사용은 전체 - MemAvailable — 해제 가능한 캐시를 사용량으로 치지 않는다 (htop 과 비슷)
#[cfg(any(target_os = "linux", test))]
fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let kb = |key: &str| -> Option<u64> {
        let line = text.lines().find(|l| l.starts_with(key))?;
        line[key.len()..].split_ascii_whitespace().next()?.parse::<u64>().ok().map(|v| v * 1024)
    };
    let total = kb("MemTotal:")?;
    Some((total.saturating_sub(kb("MemAvailable:")?), total))
}

#[cfg(target_os = "linux")]
fn cpu_times() -> Option<(u64, u64)> {
    parse_proc_stat(&std::fs::read_to_string("/proc/stat").ok()?)
}

#[cfg(target_os = "linux")]
fn mem_bytes() -> Option<(u64, u64)> {
    parse_meminfo(&std::fs::read_to_string("/proc/meminfo").ok()?)
}

/// 리눅스 밖 unix 는 정식 대상이 아니라 디스크만 낸다
#[cfg(all(unix, not(target_os = "linux")))]
fn cpu_times() -> Option<(u64, u64)> {
    None
}

#[cfg(all(unix, not(target_os = "linux")))]
fn mem_bytes() -> Option<(u64, u64)> {
    None
}

/// (마운트, 사용, 남음, 전체) — 사용량 계산은 df 와 같다: 예약 블록은 남은 용량에 넣지 않는다
#[cfg(unix)]
fn disk_bytes() -> Option<(String, u64, u64, u64)> {
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: 경로는 NUL 로 끝나는 리터럴이고 s 는 유효한 출력 버퍼다
    if unsafe { libc::statvfs(c"/".as_ptr(), &mut s) } != 0 {
        return None;
    }
    let unit = s.f_frsize as u64;
    let total = s.f_blocks as u64 * unit;
    Some(("/".into(), total.saturating_sub(s.f_bfree as u64 * unit), s.f_bavail as u64 * unit, total))
}

#[cfg(windows)]
mod win {
    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub struct FileTime {
        pub low: u32,
        pub high: u32,
    }
    impl FileTime {
        pub fn ticks(self) -> u64 {
            (self.high as u64) << 32 | self.low as u64
        }
    }
    #[repr(C)]
    #[derive(Default)]
    pub struct MemoryStatusEx {
        pub length: u32,
        pub memory_load: u32,
        pub total_phys: u64,
        pub avail_phys: u64,
        pub total_page_file: u64,
        pub avail_page_file: u64,
        pub total_virtual: u64,
        pub avail_virtual: u64,
        pub avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
        pub fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
        pub fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }
}

/// GetSystemTimes 의 kernel 은 idle 을 포함한다
#[cfg(windows)]
fn cpu_times() -> Option<(u64, u64)> {
    let (mut idle, mut kernel, mut user) = (win::FileTime::default(), win::FileTime::default(), win::FileTime::default());
    // SAFETY: 세 포인터 모두 유효한 출력 버퍼다
    if unsafe { win::GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return None;
    }
    Some((kernel.ticks() + user.ticks(), idle.ticks()))
}

#[cfg(windows)]
fn mem_bytes() -> Option<(u64, u64)> {
    let mut m = win::MemoryStatusEx { length: std::mem::size_of::<win::MemoryStatusEx>() as u32, ..Default::default() };
    // SAFETY: length 를 채운 유효한 구조체다
    if unsafe { win::GlobalMemoryStatusEx(&mut m) } == 0 {
        return None;
    }
    Some((m.total_phys.saturating_sub(m.avail_phys), m.total_phys))
}

/// Windows 에는 / 가 없어 시스템 드라이브를 본다
#[cfg(windows)]
fn disk_bytes() -> Option<(String, u64, u64, u64)> {
    let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
    let wide: Vec<u16> = format!("{drive}\\").encode_utf16().chain(std::iter::once(0)).collect();
    let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
    // SAFETY: wide 는 NUL 로 끝나고 세 포인터 모두 유효한 출력 버퍼다
    if unsafe { win::GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) } == 0 {
        return None;
    }
    Some((drive, total.saturating_sub(free), avail, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_stat_sums_first_eight_and_counts_iowait_as_idle() {
        let text = "cpu  100 10 50 800 40 5 5 0 999 999\ncpu0 1 2 3 4 5\n";
        assert_eq!(parse_proc_stat(text), Some((1010, 840)));
        assert_eq!(parse_proc_stat("intr 1 2 3\n"), None);
    }

    #[test]
    fn meminfo_used_excludes_available() {
        let text = "MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    400 kB\n";
        assert_eq!(parse_meminfo(text), Some((600 * 1024, 1000 * 1024)));
        assert_eq!(parse_meminfo("MemTotal: 1000 kB\n"), None);
    }

    #[test]
    fn cpu_percent_needs_a_previous_sample_and_keeps_last_when_time_stands_still() {
        assert_eq!(cpu_percent((1000, 800)), None);
        assert_eq!(cpu_percent((1100, 850)), Some(50.0));
        assert_eq!(cpu_percent((1100, 850)), Some(50.0));
    }
}
