; The value Core returns for "all" is the value of the loop state, and returning at a stop is
; sound: any child (ct, cf) that is then skipped would not have changed the folded value.
(set-logic QF_UF)
; Specification: the cells of the "all" table that are T, then those that are F.
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
; Execution: the value the "all" loop state stands for.
(define-fun fin_t ((s Bool) (u Bool)) Bool (and (not s) (not u)))
(define-fun fin_f ((s Bool) (u Bool)) Bool s)
; Execution: what Core returns for "all". A stopped loop returns false. A loop that ran out of
; children returns unknown if it saw one, and true otherwise.
(define-fun ret_t () Bool (ite stop false (ite seen false true)))
(define-fun ret_f () Bool (ite stop true (ite seen false false)))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= ret_t (fin_t stop seen))
  (= ret_f (fin_f stop seen))
  (=> stop (= (all_t ret_t ret_f ct cf) ret_t))
  (=> stop (= (all_f ret_t ret_f ct cf) ret_f)))))
(check-sat)
