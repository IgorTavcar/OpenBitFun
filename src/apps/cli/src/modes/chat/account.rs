impl ChatMode {
    fn replace_external_conflict_preferences(
        &mut self,
        preferences: ExternalSourceConflictPreferences,
    ) {
        self.external_source_conflict_choices = preferences.choices;
        self.external_source_conflict_lineage_current_keys = preferences.lineage_current_keys;
        self.external_source_conflicted_candidate_ids = preferences.conflicted_candidate_ids;
    }

    fn open_login_or_account_panel(
        &self,
        chat_view: &mut ChatView,
        chat_state: &ChatState,
        rt_handle: &tokio::runtime::Handle,
    ) {
        let snapshot = tokio::task::block_in_place(|| {
            rt_handle.block_on(async {
                let account = self.account_runtime.as_ref().ok_or_else(|| {
                    anyhow::anyhow!("Account management is unavailable for this TUI Host")
                })?;
                Ok::<_, anyhow::Error>(crate::account::account_snapshot_projection(
                    account.snapshot().await,
                ))
            })
        });
        match snapshot {
            Ok(snapshot) if snapshot.logged_in => self.open_account_panel(chat_view, snapshot),
            Ok(_) => chat_view.show_login_form(),
            Err(error) => {
                tracing::warn!(
                    "Failed to load account: {}",
                    crate::account::bounded_account_error(&error.to_string())
                );
                chat_view.show_login_form();
                chat_view.login_form_set_error(format!(
                    "Failed to load account: {}",
                    crate::account_guidance::account_failure_line(&error.to_string())
                ));
            }
        }
        let _ = chat_state;
    }

    fn open_account_panel(&self, chat_view: &mut ChatView, snapshot: AccountSnapshotProjection) {
        let Some(info) = snapshot.info else {
            chat_view.show_login_form();
            return;
        };
        chat_view.show_account_panel(info, snapshot.identity, snapshot.devices);
    }

    fn cancel_github_poller(
        &mut self,
        transaction_id: Option<String>,
        rt_handle: &tokio::runtime::Handle,
    ) {
        let tx = transaction_id.or_else(|| {
            self.github_poller
                .as_ref()
                .map(|poller| poller.transaction_id().to_string())
        });
        self.github_poller = None;
        if let (Some(account), Some(tx_id)) = (self.account_runtime.as_ref(), tx) {
            let account = Arc::clone(account);
            rt_handle.spawn(async move {
                account.cancel_github_auth(Some(tx_id)).await;
            });
        }
    }

    fn poll_github_login_events(
        &mut self,
        chat_view: &mut ChatView,
        chat_state: &mut ChatState,
        rt_handle: &tokio::runtime::Handle,
    ) -> bool {
        use crate::ui::github_login::GitHubPollEvent;
        if !chat_view.login_form_visible() {
            if self.github_poller.is_some() {
                self.cancel_github_poller(None, rt_handle);
            }
            return false;
        }
        let Some(event) = self.github_poller.as_mut().and_then(|p| p.try_recv()) else {
            return false;
        };
        match event {
            GitHubPollEvent::Complete(login) => {
                self.github_poller = None;
                chat_state.add_system_message(crate::account::account_login_status_message(&login));
                self.open_login_or_account_panel(chat_view, chat_state, rt_handle);
            }
            GitHubPollEvent::Expired(message) => {
                self.github_poller = None;
                chat_view.login_form_set_error(message);
            }
            GitHubPollEvent::TransientError(error) => {
                tracing::debug!(
                    "Background GitHub sign-in poll hit a transient error: {}",
                    crate::account::bounded_account_error(&error)
                );
                return false;
            }
        }
        true
    }

    fn handle_login_form_action(
        &mut self,
        action: LoginFormAction,
        chat_view: &mut ChatView,
        chat_state: &mut ChatState,
        rt_handle: &tokio::runtime::Handle,
    ) -> Result<Option<ChatExitReason>> {
        match action {
            LoginFormAction::SendCode(email) => {
                self.cancel_github_poller(None, rt_handle);
                let result = tokio::task::block_in_place(|| {
                    rt_handle.block_on(async {
                        let account = self.account_runtime.as_ref().ok_or_else(|| {
                            anyhow::anyhow!("Account management is unavailable for this TUI Host")
                        })?;
                        account.start_email_sign_in(email, None).await
                    })
                });
                match result {
                    Ok(challenge) => chat_view.login_form_set_challenge(challenge),
                    Err(error) => chat_view.login_form_set_error(
                        crate::account::email_sign_in_failure(&error.to_string()),
                    ),
                }
            }
            LoginFormAction::VerifyCode { challenge_id, code } => {
                let result = tokio::task::block_in_place(|| {
                    rt_handle.block_on(async {
                        let account = self.account_runtime.as_ref().ok_or_else(|| {
                            anyhow::anyhow!("Account management is unavailable for this TUI Host")
                        })?;
                        account.verify_email_sign_in(challenge_id, code).await
                    })
                });
                match result {
                    Ok(login) => {
                        chat_state.add_system_message(
                            crate::account::account_login_status_message(&login),
                        );
                        self.open_login_or_account_panel(chat_view, chat_state, rt_handle);
                    }
                    Err(error) => {
                        tracing::warn!(
                            "Email sign-in failed: {}",
                            crate::account::bounded_account_error(&error.to_string())
                        );
                        chat_view.login_form_set_error(crate::account::email_sign_in_failure(
                            &error.to_string(),
                        ));
                    }
                }
            }
            LoginFormAction::GitHub(transaction_id) => {
                if transaction_id.is_none() {
                    self.cancel_github_poller(None, rt_handle);
                }
                let result = tokio::task::block_in_place(|| {
                    rt_handle.block_on(async {
                        let account = self.account_runtime.as_ref().ok_or_else(|| {
                            anyhow::anyhow!("Account management is unavailable for this TUI Host")
                        })?;
                        account.advance_github_login(transaction_id).await
                    })
                });
                use openbitfun_core::service::remote_connect::account_runtime::AccountLoginProgress;
                match result {
                    Ok(AccountLoginProgress::Authorization(authorization)) => {
                        let status = crate::ui::github_login::deliver_github_authorization_link(
                            &authorization.authorization_url,
                        );
                        if let Some(account) = self.account_runtime.as_ref() {
                            self.github_poller =
                                Some(crate::ui::github_login::GitHubAutoPoller::start(
                                    rt_handle,
                                    Arc::clone(account),
                                    &authorization,
                                ));
                        }
                        chat_view.login_form_set_authorization_with_status(authorization, status);
                    }
                    Ok(AccountLoginProgress::Waiting) => chat_view.login_form_set_status(
                        "Still waiting for browser authorization… (O Open again, C Copy link)",
                    ),
                    Ok(AccountLoginProgress::Complete(login)) => {
                        self.github_poller = None;
                        chat_state.add_system_message(
                            crate::account::account_login_status_message(&login),
                        );
                        self.open_login_or_account_panel(chat_view, chat_state, rt_handle);
                    }
                    Err(error) => {
                        self.github_poller = None;
                        tracing::warn!(
                            "Login failed: {}",
                            crate::account::bounded_account_error(&error.to_string())
                        );
                        chat_view.login_form_set_error(format!(
                            "Login failed: {}",
                            crate::account_guidance::account_failure_line(&error.to_string())
                        ));
                    }
                }
            }
            LoginFormAction::OpenBrowser(url) => {
                match crate::ui::github_login::open_github_url_in_browser(&url) {
                    Ok(()) => chat_view.login_form_set_status(
                        "Opened GitHub sign-in in your browser. Waiting for authorization…",
                    ),
                    Err(error) => {
                        let copied = crate::ui::github_login::copy_url_to_clipboard(&url);
                        chat_view.login_form_set_error(format!(
                            "{error}. {}",
                            crate::ui::github_login::format_copy_status(copied)
                        ));
                    }
                }
            }
            LoginFormAction::CopyLink(url) => {
                let outcome = crate::ui::github_login::copy_url_to_clipboard(&url);
                chat_view
                    .login_form_set_status(&crate::ui::github_login::format_copy_status(outcome));
            }
            LoginFormAction::CancelGitHub(tx) => {
                self.cancel_github_poller(tx, rt_handle);
            }
            LoginFormAction::Logout => {
                self.cancel_github_poller(None, rt_handle);
                match tokio::task::block_in_place(|| {
                    rt_handle.block_on(async {
                        let account = self.account_runtime.as_ref().ok_or_else(|| {
                            anyhow::anyhow!("Account management is unavailable for this TUI Host")
                        })?;
                        account.logout().await?;
                        Ok::<_, anyhow::Error>(crate::account::account_snapshot_projection(
                            account.snapshot().await,
                        ))
                    })
                }) {
                    Ok(_) => {
                        chat_view.show_login_form();
                        chat_state.add_system_message("Logged out.".to_string());
                    }
                    Err(e) => {
                        tracing::warn!(
                            "Logout failed: {}",
                            crate::account::bounded_account_error(&e.to_string())
                        );
                        chat_view.login_form_set_error(format!(
                            "Logout failed: {}",
                            crate::account_guidance::account_failure_line(&e.to_string())
                        ));
                    }
                }
            }
            LoginFormAction::Cancel => {
                self.cancel_github_poller(None, rt_handle);
                chat_view.set_status(Some("Account panel closed".to_string()));
            }
            LoginFormAction::None => {}
        }
        Ok(None)
    }

    /// Check if any popup is currently visible
    fn any_popup_visible(&self, chat_view: &ChatView) -> bool {
        chat_view.command_palette_visible()
            || chat_view.model_selector_visible()
            || chat_view.agent_selector_visible()
            || chat_view.session_selector_visible()
            || chat_view.session_lineage_selector_visible()
            || chat_view.fork_selector_visible()
            || chat_view.timeline_selector_visible()
            || chat_view.prompt_stash_selector_visible()
            || chat_view.message_queue_visible()
            || chat_view.export_dialog_visible()
            || chat_view.skill_selector_visible()
            || chat_view.subagent_selector_visible()
            || chat_view.mcp_selector_visible()
            || chat_view.mcp_add_dialog_visible()
            || chat_view.provider_selector_visible()
            || chat_view.model_config_form_visible()
            || chat_view.login_form_visible()
            || chat_view.theme_selector_visible()
            || chat_view.info_popup_visible()
            || chat_view.prompt_command_shell_review_visible()
            || chat_view.workspace_diff_visible()
    }

    /// Close all popups and clear the navigation stack
    fn close_all_popups(&mut self, chat_view: &mut ChatView) {
        // Cancel theme preview if active
        if chat_view.theme_selector_visible() {
            chat_view.cancel_theme_preview();
        }
        chat_view.hide_command_palette();
        chat_view.hide_model_selector();
        chat_view.hide_agent_selector();
        chat_view.hide_session_selector();
        chat_view.hide_session_lineage_selector();
        chat_view.hide_fork_selector();
        chat_view.hide_timeline_selector();
        chat_view.hide_prompt_stash_selector();
        chat_view.hide_message_queue();
        chat_view.hide_export_dialog();
        chat_view.hide_skill_selector();
        chat_view.hide_subagent_selector();
        chat_view.hide_mcp_selector();
        chat_view.hide_mcp_add_dialog();
        chat_view.hide_provider_selector();
        chat_view.hide_model_config_form();
        chat_view.hide_login_form();
        self.github_poller = None;
        chat_view.hide_theme_selector();
        chat_view.dismiss_info_popup();
        chat_view.hide_prompt_command_shell_review();
        self.pending_prompt_command_shell_invocation = None;
        chat_view.hide_workspace_diff();
        chat_view.popup_stack.clear();
    }

    /// Navigate back to the previous popup in the stack, or close all if at the root
    fn navigate_back(&self, chat_view: &mut ChatView) {
        // Pop the current popup from the stack and hide it
        if let Some(current) = chat_view.popup_stack.pop() {
            // Hide the current popup
            match current {
                crate::ui::chat::PopupType::CommandPalette => chat_view.hide_command_palette(),
                crate::ui::chat::PopupType::ModelSelector => chat_view.hide_model_selector(),
                crate::ui::chat::PopupType::AgentSelector => chat_view.hide_agent_selector(),
                crate::ui::chat::PopupType::SessionSelector => chat_view.hide_session_selector(),
                crate::ui::chat::PopupType::SessionLineageSelector => {
                    chat_view.hide_session_lineage_selector()
                }
                crate::ui::chat::PopupType::ForkSelector => chat_view.hide_fork_selector(),
                crate::ui::chat::PopupType::TimelineSelector => chat_view.hide_timeline_selector(),
                crate::ui::chat::PopupType::MessageQueue => chat_view.hide_message_queue(),
                crate::ui::chat::PopupType::PromptStashSelector => {
                    chat_view.hide_prompt_stash_selector()
                }
                crate::ui::chat::PopupType::ExportDialog => chat_view.hide_export_dialog(),
                crate::ui::chat::PopupType::SkillSelector => chat_view.hide_skill_selector(),
                crate::ui::chat::PopupType::SubagentSelector => chat_view.hide_subagent_selector(),
                crate::ui::chat::PopupType::McpSelector => chat_view.hide_mcp_selector(),
                crate::ui::chat::PopupType::McpAddDialog => chat_view.hide_mcp_add_dialog(),
                crate::ui::chat::PopupType::ProviderSelector => chat_view.hide_provider_selector(),
                crate::ui::chat::PopupType::ModelConfigForm => chat_view.hide_model_config_form(),
                crate::ui::chat::PopupType::LoginForm => chat_view.hide_login_form(),
                crate::ui::chat::PopupType::ThemeSelector => {
                    chat_view.hide_theme_selector();
                    chat_view.cancel_theme_preview();
                }
                crate::ui::chat::PopupType::InfoPopup => chat_view.dismiss_info_popup(),
                crate::ui::chat::PopupType::WorkspaceDiff => chat_view.hide_workspace_diff(),
            }

            // If there's a previous popup in the stack, re-show it
            if let Some(previous) = chat_view.popup_stack.peek() {
                match previous {
                    crate::ui::chat::PopupType::CommandPalette => {
                        chat_view.reshow_command_palette()
                    }
                    crate::ui::chat::PopupType::ModelSelector => chat_view.reshow_model_selector(),
                    crate::ui::chat::PopupType::AgentSelector => chat_view.reshow_agent_selector(),
                    crate::ui::chat::PopupType::SessionSelector => {
                        chat_view.reshow_session_selector()
                    }
                    crate::ui::chat::PopupType::SessionLineageSelector => {
                        chat_view.reshow_session_lineage_selector()
                    }
                    crate::ui::chat::PopupType::ForkSelector => chat_view.reshow_fork_selector(),
                    crate::ui::chat::PopupType::TimelineSelector => {
                        chat_view.reshow_timeline_selector()
                    }
                    crate::ui::chat::PopupType::MessageQueue => chat_view.reshow_message_queue(),
                    crate::ui::chat::PopupType::PromptStashSelector => {
                        chat_view.reshow_prompt_stash_selector()
                    }
                    crate::ui::chat::PopupType::ExportDialog => {}
                    crate::ui::chat::PopupType::SkillSelector => chat_view.reshow_skill_selector(),
                    crate::ui::chat::PopupType::SubagentSelector => {
                        chat_view.reshow_subagent_selector()
                    }
                    crate::ui::chat::PopupType::McpSelector => chat_view.reshow_mcp_selector(),
                    crate::ui::chat::PopupType::McpAddDialog => chat_view.reshow_mcp_add_dialog(),
                    crate::ui::chat::PopupType::ProviderSelector => {
                        chat_view.reshow_provider_selector()
                    }
                    crate::ui::chat::PopupType::ModelConfigForm => {
                        chat_view.reshow_model_config_form()
                    }
                    crate::ui::chat::PopupType::LoginForm => chat_view.reshow_login_form(),
                    crate::ui::chat::PopupType::ThemeSelector => chat_view.reshow_theme_selector(),
                    crate::ui::chat::PopupType::InfoPopup => {}
                    crate::ui::chat::PopupType::WorkspaceDiff => chat_view.reshow_workspace_diff(),
                }
            }
        }
    }
}
