; Three pigeons do not fit in two holes. Refuting this needs a learned clause, so the solver's
; self-check has to verify at least one RUP step.
(set-logic QF_UF)
(declare-const p1h1 Bool)
(declare-const p1h2 Bool)
(declare-const p2h1 Bool)
(declare-const p2h2 Bool)
(declare-const p3h1 Bool)
(declare-const p3h2 Bool)
; Every pigeon has a hole.
(assert (or p1h1 p1h2))
(assert (or p2h1 p2h2))
(assert (or p3h1 p3h2))
; No hole has two pigeons.
(assert (not (and p1h1 p2h1)))
(assert (not (and p1h1 p3h1)))
(assert (not (and p2h1 p3h1)))
(assert (not (and p1h2 p2h2)))
(assert (not (and p1h2 p3h2)))
(assert (not (and p2h2 p3h2)))
(check-sat)
