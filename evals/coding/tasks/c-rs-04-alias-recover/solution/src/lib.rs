//! ledgerx: a plain-text double-entry bookkeeping tool.
//!
//! A journal is a text file of transactions; ledgerx parses it, checks that every transaction balances, and reports on it.
//! The modules, from the bottom up: [`dates`], [`account`], [`errors`], [`macros`] (amount shorthands), [`transaction`], [`journal`] (the parser),
//! [`filters`] (the query language), [`report`], [`stats`], [`export`], [`config`] (settings), [`check`] and [`cli`].
#[macro_use]
pub mod macros;
pub mod account;
pub mod check;
pub mod cli;
pub mod config;
pub mod dates;
pub mod errors;
pub mod export;
pub mod filters;
pub mod journal;
pub mod report;
pub mod stats;
pub mod transaction;
