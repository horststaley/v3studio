//! A token bucket, in thousandths of a request, so it needs no floating point.

use std::time::Instant;

pub struct TokenBucket {
    /// Most requests in one burst.
    capacity: u64,
    /// Requests a second, refilled continuously.
    per_second: u64,
    /// Thousandths of a request in hand.
    milli_tokens: u64,
    last: Instant,
}

impl TokenBucket {
    pub fn new(capacity: u64, per_second: u64, now: Instant) -> Self {
        TokenBucket {
            capacity,
            per_second,
            milli_tokens: capacity.saturating_mul(1000),
            last: now,
        }
    }

    /// Takes one request's token, if there is one. A `now` earlier than the last call counts as
    /// no time passed.
    pub fn take(&mut self, now: Instant) -> bool {
        self.take_n(now, 1)
    }

    /// Takes `n` tokens at once, for a request that costs that many, or none if there are fewer.
    pub fn take_n(&mut self, now: Instant, n: u64) -> bool {
        let elapsed_ms = now.saturating_duration_since(self.last).as_millis();
        if elapsed_ms > 0 {
            let refill = u64::try_from(elapsed_ms)
                .unwrap_or(u64::MAX)
                .saturating_mul(self.per_second);
            self.milli_tokens = self
                .milli_tokens
                .saturating_add(refill)
                .min(self.capacity.saturating_mul(1000));
            self.last = now;
        }
        let cost = n.saturating_mul(1000);
        if self.milli_tokens >= cost {
            self.milli_tokens -= cost;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::time::Duration;

    #[test]
    fn allows_a_burst_then_the_rate() {
        let start = Instant::now();
        let mut bucket = TokenBucket::new(3, 2, start);
        assert!((0..3).all(|_| bucket.take(start)));
        assert!(!bucket.take(start));
        assert!(bucket.take(start + Duration::from_millis(500)));
        assert!(!bucket.take(start + Duration::from_millis(500)));
    }

    proptest! {
        #[test]
        fn never_allows_more_than_burst_plus_rate(
            capacity in 1u64..50,
            per_second in 1u64..50,
            steps in proptest::collection::vec(0u64..400, 1..300),
        ) {
            let start = Instant::now();
            let mut bucket = TokenBucket::new(capacity, per_second, start);
            let (mut elapsed_ms, mut allowed) = (0u64, 0u64);
            for step in steps {
                elapsed_ms += step;
                if bucket.take(start + Duration::from_millis(elapsed_ms)) {
                    allowed += 1;
                }
                prop_assert!(bucket.milli_tokens <= capacity * 1000);
                prop_assert!(allowed * 1000 <= capacity * 1000 + elapsed_ms * per_second);
            }
        }
    }
}
