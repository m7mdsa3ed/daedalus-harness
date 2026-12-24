//! A motion of the phone that asks for the assistant: shaken three times, or turned about its long
//! side and back. The web client's own rules (client/src/lib/motion-gesture.ts).
#![cfg_attr(not(target_family = "wasm"), allow(dead_code))]

use crate::prefs::{Gesture, Sensitivity};
use std::collections::VecDeque;

/// One reading: when in milliseconds, the push in m/s2 without gravity, and the turn about the
/// phone's long side in degrees a second.
#[derive(Clone, Copy, Debug)]
pub struct Sample {
    pub t: f64,
    pub push: [f32; 3],
    pub turn: f32,
}

/// Said each time the motion was made, for the setting that tries it out.
pub struct Felt;
impl gpui_kit::Global for Felt {}

/// After one, nothing counts for this long.
const REST: f64 = 2_000.;

/// Three jolts, each the other way along the same side, within 800 ms.
fn shaken(samples: &VecDeque<Sample>, how: Sensitivity) -> bool {
    let least = match how {
        Sensitivity::Gentle => 11.,
        Sensitivity::Normal => 15.,
        Sensitivity::Firm => 20.,
    };
    let end = samples.back().map_or(0., |s| s.t);
    let (mut count, mut last, mut within) = (0, None, false);
    for s in samples.iter().filter(|s| end - s.t <= 800.) {
        if s.push.iter().map(|v| v * v).sum::<f32>().sqrt() < least {
            within = false;
            continue;
        }
        if std::mem::replace(&mut within, true) {
            continue;
        }
        let side = (1..3).fold(0, |a, n| if s.push[n].abs() > s.push[a].abs() { n } else { a });
        let now = (side, s.push[side] > 0.);
        match last {
            Some(before) if before == now => continue,
            Some((other, _)) if other != side => count = 0,
            _ => {}
        }
        count += 1;
        last = Some(now);
        if count == 3 {
            return true;
        }
    }
    false
}

/// Turned one way and then the other within 600 ms.
fn twisted(samples: &VecDeque<Sample>, how: Sensitivity) -> bool {
    let least = match how {
        Sensitivity::Gentle => 180.,
        Sensitivity::Normal => 250.,
        Sensitivity::Firm => 330.,
    };
    let end = samples.back().map_or(0., |s| s.t);
    let mut turns = samples.iter().filter(|s| end - s.t <= 600. && s.turn.abs() >= least).map(|s| s.turn > 0.);
    turns.next().is_some_and(|first| turns.any(|way| way != first))
}

#[derive(Default)]
pub struct Detector {
    samples: VecDeque<Sample>,
    rests: f64,
}

impl Detector {
    /// Whether this reading completes the motion.
    pub fn feels(&mut self, gesture: Gesture, how: Sensitivity, sample: Sample) -> bool {
        self.samples.push_back(sample);
        while self.samples.front().is_some_and(|s| sample.t - s.t > 1_000.) {
            self.samples.pop_front();
        }
        let made = sample.t >= self.rests
            && match gesture {
                Gesture::Off => false,
                Gesture::Shake => shaken(&self.samples, how),
                Gesture::Twist => twisted(&self.samples, how),
            };
        if made {
            self.rests = sample.t + REST;
            self.samples.clear();
        }
        made
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    fn count(gesture: Gesture, readings: &[(f64, f32, f32)]) -> usize {
        let mut d = Detector::default();
        readings.iter().filter(|(t, x, turn)| d.feels(gesture, Sensitivity::Normal, Sample { t: *t, push: [*x, 0., 0.], turn: *turn })).count()
    }

    #[test]
    fn a_shake_is_three_jolts_there_and_back() {
        let shake = [(0., 18., 0.), (100., 0., 0.), (200., -18., 0.), (300., 0., 0.), (400., 18., 0.)];
        assert_eq!(count(Gesture::Shake, &shake), 1);
        assert_eq!(count(Gesture::Off, &shake), 0);
        // Steps jolt one way, and slow ones are not one shake.
        assert_eq!(count(Gesture::Shake, &shake.map(|(t, x, r)| (t, x.abs(), r))), 0);
        assert_eq!(count(Gesture::Shake, &shake.map(|(t, x, r)| (t * 4., x, r))), 0);
        // Going on shaking does not ask twice.
        let on: Vec<_> = (0..12).map(|n| (n as f64 * 100., [18., 0., -18., 0.][n % 4], 0.)).collect();
        assert_eq!(count(Gesture::Shake, &on), 1);
    }

    #[test]
    fn a_twist_goes_and_comes_back() {
        assert_eq!(count(Gesture::Twist, &[(0., 0., 300.), (300., 0., -300.)]), 1);
        assert_eq!(count(Gesture::Twist, &[(0., 0., 300.), (300., 0., 300.)]), 0);
        assert_eq!(count(Gesture::Twist, &[(0., 0., 300.), (900., 0., -300.)]), 0);
    }
}
