//! The integer contract with the server. Mirrors server/src/compat.ts: bump both together.

pub const API: u32 = 2;
pub const MIN_SERVER_API: u32 = 0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Compat {
    Ok,
    ServerOld,
    ClientOld,
}

/// A server that says no `api` predates the number, and is 0.
pub fn compat_of(api: Option<u32>, min_client_api: Option<u32>) -> Compat {
    if api.unwrap_or(0) < MIN_SERVER_API {
        Compat::ServerOld
    } else if API < min_client_api.unwrap_or(0) {
        Compat::ClientOld
    } else {
        Compat::Ok
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The other half of the contract is TypeScript, so read it rather than trust a comment.
    #[test]
    fn mirrors_the_server() {
        let source = include_str!("../../server/src/compat.ts");
        let read = |name: &str| -> u32 {
            let line = source.lines().find(|l| l.starts_with(&format!("export const {name} = "))).unwrap();
            line.rsplit(' ').next().unwrap().trim_end_matches(';').parse().unwrap()
        };
        assert_eq!(read("API"), API);
        assert_eq!(read("MIN_SERVER_API"), MIN_SERVER_API);
    }

    #[test]
    fn only_a_definite_answer_blocks() {
        assert_eq!(compat_of(None, None), Compat::Ok);
        assert_eq!(compat_of(Some(9), Some(API + 1)), Compat::ClientOld);
    }
}
