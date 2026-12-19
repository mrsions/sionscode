//! `flagEnabled` (`packages/tui/src/config/flag.ts`): whether a feature flag is on in this client, from its own
//! settings. The server resolves the same key from its own config, so the two can differ.

use indexmap::IndexMap;

use crate::generated::flags::{DEFAULT_ON, FLAGS, LOCAL_ONLY, OPT_IN_ONLY};

/// The `OPENCODE_FLAGS` entry that turns on every flag but the opt-in-only ones.
const WILDCARD: &str = "all";

/// What decided a flag, highest priority first, as core's `FlagResolve.State` names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// `OPENCODE_FLAGS`, which no setting overrides.
    Env,
    Config,
    Default,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Env => "env",
            Self::Config => "config",
            Self::Default => "default",
        }
    }
}

/// `flagEnabled`: whether the flag is on. See [`state`].
pub fn enabled(
    key: &str,
    experimental: Option<&IndexMap<String, bool>>,
    channel: &str,
    overrides: Option<&str>,
) -> bool {
    state(key, experimental, channel, overrides).0
}

/// `flagState`: whether the flag is on, and what decided it. `OPENCODE_FLAGS` (`key` or `-key`, then `all`), then
/// `experimental.<key>`, then `experimental.all_flags`, then default-on preferences or `local` and `dev` builds.
/// An opt-in-only flag skips `all`, `all_flags` and the build default, so only its own name turns it on, and a
/// local-only flag is off outside local and dev builds whatever sets it.
pub fn state(
    key: &str,
    experimental: Option<&IndexMap<String, bool>>,
    channel: &str,
    overrides: Option<&str>,
) -> (bool, Source) {
    debug_assert!(FLAGS.contains(&key), "{key} is not a feature flag");
    let local = on_by_default(channel);
    if LOCAL_ONLY.contains(&key) && !local {
        return (false, Source::Default);
    }
    let opt_in = OPT_IN_ONLY.contains(&key);
    let env = parse(overrides.unwrap_or_default());
    let all = env.get(WILDCARD) == Some(&true) && !opt_in;
    if let Some(value) = env.get(key).copied().or(all.then_some(true)) {
        return (value, Source::Env);
    }
    let setting = |name: &str| experimental.and_then(|flags| flags.get(name)).copied();
    let configured = setting(key).or((!opt_in && setting("all_flags") == Some(true)).then_some(true));
    match configured {
        Some(value) => (value, Source::Config),
        None => (DEFAULT_ON.contains(&key) || (!opt_in && local), Source::Default),
    }
}

/// `ConfigFlag.onByDefault`: a release or branch preview keeps experimental defaults off; default-on preferences
/// are resolved separately in [`state`].
pub fn on_by_default(channel: &str) -> bool {
    matches!(channel, "local" | "dev")
}

/// `ConfigFlag.overrides`: a comma-separated list such as `schedules,-media_blob`, as each key's setting; a leading `-`
/// turns a key off, and a later entry for the same key wins.
fn parse(list: &str) -> IndexMap<&str, bool> {
    list.split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| item.strip_prefix('-').map_or((item, true), |key| (key, false)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_on_preferences_keep_explicit_overrides() {
        for channel in ["local", "dev", "latest", "beta", "oc-branch"] {
            assert_eq!(state("workspace_temp", None, channel, None), (true, Source::Default));
            for value in [true, false] {
                let settings = IndexMap::from([("workspace_temp".into(), value)]);
                assert_eq!(state("workspace_temp", Some(&settings), channel, None), (value, Source::Config));
                let override_ = if value { "-workspace_temp" } else { "workspace_temp" };
                assert_eq!(state("workspace_temp", Some(&settings), channel, Some(override_)), (!value, Source::Env));
            }
            let settings = IndexMap::from([("all_flags".into(), false)]);
            assert_eq!(state("workspace_temp", Some(&settings), channel, Some("-all")), (true, Source::Default));
            assert_eq!(state("workspace_temp", None, channel, Some("all")), (true, Source::Env));
        }
    }

    #[test]
    fn opt_in_and_local_only_flags_keep_their_gates() {
        for channel in ["local", "dev", "latest", "beta", "oc-branch"] {
            let settings = IndexMap::from([("all_flags".into(), true)]);
            assert_eq!(state("env_secrets", Some(&settings), channel, Some("all")), (false, Source::Default));
            assert_eq!(state("env_secrets", Some(&settings), channel, Some("env_secrets")), (true, Source::Env));
            let local = on_by_default(channel);
            assert_eq!(
                state("opencode_api", Some(&settings), channel, Some("all")),
                if local { (true, Source::Env) } else { (false, Source::Default) }
            );
        }
    }
}
