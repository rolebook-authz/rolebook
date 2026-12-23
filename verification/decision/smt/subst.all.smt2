; Replacing a fixed child (xt, xf) of "all" by its value (kt, kf) preserves the parent, on
; either side of any sibling (st, sf) and at any position of a longer list.
(set-logic QF_UF)
; Specification: the cells of the "all" table that are T, then those that are F.
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
(declare-const xt Bool)
(declare-const xf Bool)
(declare-const kt Bool)
(declare-const kf Bool)
(declare-const st Bool)
(declare-const sf Bool)
(declare-const stop Bool)
(declare-const seen Bool)
; Execution: the "all" loop reads the replaced child, then one later sibling, from any state.
(define-fun stop_after ((s Bool) (vt Bool) (vf Bool)) Bool (or s vf))
(define-fun seen_after ((s Bool) (u Bool) (vt Bool) (vf Bool)) Bool
  (or u (and (not s) (not vf) (not vt))))
(define-fun end_stop ((vt Bool) (vf Bool)) Bool (stop_after (stop_after stop vt vf) st sf))
(define-fun end_seen ((vt Bool) (vf Bool)) Bool
  (seen_after (stop_after stop vt vf) (seen_after stop seen vt vf) st sf))
(assert (not (and xt xf)))
(assert (not (and kt kf)))
(assert (not (and st sf)))
; Fixedness premise: on this arbitrary residual input the subtree returns its fixed value.
(assert (= xt kt))
(assert (= xf kf))
(check-sat)
(assert (not (and
  (= (all_t xt xf st sf) (all_t kt kf st sf))
  (= (all_f xt xf st sf) (all_f kt kf st sf))
  (= (all_t st sf xt xf) (all_t st sf kt kf))
  (= (all_f st sf xt xf) (all_f st sf kt kf))
  (= (end_stop xt xf) (end_stop kt kf))
  (= (end_seen xt xf) (end_seen kt kf)))))
(check-sat)
